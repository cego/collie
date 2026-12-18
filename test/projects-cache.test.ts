import { afterEach, beforeEach, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber, FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { runOnPath } from "./support/forge";
import { FakeBin } from "./support/bin";
import { Rig } from "./support/recorder";
import { writeConfigValue } from "../src/config";
import {
  CHECKOUTS_CACHE_TTL_MS,
  checkoutsUnder,
  clearProjectsCache,
  readGitCheckoutInfo,
  repositoryCheckout,
} from "../src/projects";

let rig: Rig;

beforeEach(() =>
  runOnPath(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      clearProjectsCache();
    }),
  ),
);

afterEach(() => runOnPath(rig.close()));

test("readGitCheckoutInfo reads .git/config and .git/HEAD directly for checkouts and linked worktrees", () =>
  runOnPath(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const mainRepo = `${rig.root}/main-repo`;
      yield* fs.makeDirectory(`${mainRepo}/.git/worktrees/wt1`, { recursive: true });
      yield* fs.writeFileString(
        `${mainRepo}/.git/config`,
        `[core]
\trepositoryformatversion = 0
[remote "origin"]
\turl = git@github.com:cego/collie.git # primary remote
[remote "upstream"]
\turl = "https://gitlab.cego.dk/cego/collie.git"
`,
      );
      yield* fs.writeFileString(`${mainRepo}/.git/HEAD`, "ref: refs/heads/main\n");

      const mainInfo = yield* readGitCheckoutInfo(mainRepo);
      expect(mainInfo).toEqual({
        gitDir: `${mainRepo}/.git`,
        commonDir: `${mainRepo}/.git`,
        head: "ref: refs/heads/main",
        origin: ["git@github.com:cego/collie.git"],
        upstream: ["https://gitlab.cego.dk/cego/collie.git"],
        needsFallback: false,
      });

      const worktree = `${rig.root}/wt1`;
      yield* fs.makeDirectory(worktree, { recursive: true });
      yield* fs.writeFileString(`${worktree}/.git`, "gitdir: ../main-repo/.git/worktrees/wt1\n");
      yield* fs.writeFileString(`${mainRepo}/.git/worktrees/wt1/commondir`, "../..\n");
      yield* fs.writeFileString(
        `${mainRepo}/.git/worktrees/wt1/HEAD`,
        "ref: refs/heads/feature-branch\n",
      );

      const wtInfo = yield* readGitCheckoutInfo(worktree);
      expect(wtInfo).toEqual({
        gitDir: `${mainRepo}/.git/worktrees/wt1`,
        commonDir: `${mainRepo}/.git`,
        head: "ref: refs/heads/feature-branch",
        origin: ["git@github.com:cego/collie.git"],
        upstream: ["https://gitlab.cego.dk/cego/collie.git"],
        needsFallback: false,
      });
    }),
  ));

test("repositoryCheckout resolves remotes from .git/config without spawning git", () =>
  runOnPath(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = `${rig.root}/fast-projects`;
      const repoDir = `${root}/collie`;
      yield* fs.makeDirectory(`${repoDir}/.git`, { recursive: true });
      yield* fs.writeFileString(
        `${repoDir}/.git/config`,
        `[remote "origin"]\n\turl = git@github.com:cego/collie.git\n`,
      );
      yield* fs.writeFileString(`${repoDir}/.git/HEAD`, "ref: refs/heads/main\n");
      yield* writeConfigValue(rig.userDir, "projects.root", root);

      const bin = yield* FakeBin.make(`${rig.root}/no-git-bin`);
      yield* Effect.addFinalizer(() => bin.restore());
      yield* bin.add("git", "echo 'git should not be called' >&2; exit 99");

      const found = yield* repositoryCheckout(rig.pluginEnv(), "cego/collie");
      expect(found).toEqual({ path: repoDir, remote: "origin" });
    }),
  ));

test("repositoryCheckout matches mixed-case remote slugs case-insensitively and strips trailing slashes on bare names", () =>
  runOnPath(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = `${rig.root}/mixed-case-projects`;
      const repoDir = `${root}/PaymentService`;
      yield* fs.makeDirectory(`${repoDir}/.git`, { recursive: true });
      yield* fs.writeFileString(
        `${repoDir}/.git/config`,
        `[remote "origin"]\n\turl = git@GitHub.com:MyOrg/PaymentService.git\n`,
      );
      yield* fs.writeFileString(`${repoDir}/.git/HEAD`, "ref: refs/heads/main\n");
      yield* writeConfigValue(rig.userDir, "projects.root", root);

      expect(yield* repositoryCheckout(rig.pluginEnv(), "github.com/myorg/paymentservice")).toEqual(
        { path: repoDir, remote: "origin" },
      );
      expect(
        yield* repositoryCheckout(rig.pluginEnv(), "https://github.com/myorg/paymentservice/"),
      ).toEqual({ path: repoDir, remote: "origin" });
      expect(yield* repositoryCheckout(rig.pluginEnv(), "myorg/paymentservice/")).toEqual({
        path: repoDir,
        remote: "origin",
      });
      expect(yield* repositoryCheckout(rig.pluginEnv(), "MYORG/PAYMENTSERVICE")).toEqual({
        path: repoDir,
        remote: "origin",
      });
    }),
  ));

test("checkoutsUnder caches discovery for its TTL and refreshes after expiry", () =>
  runOnPath(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = `${rig.root}/ttl-projects`;
      yield* fs.makeDirectory(`${root}/alpha/.git`, { recursive: true });

      expect(yield* checkoutsUnder(root)).toEqual([`${root}/alpha`]);

      yield* fs.makeDirectory(`${root}/beta/.git`, { recursive: true });
      expect(yield* checkoutsUnder(root)).toEqual([`${root}/alpha`]);

      yield* TestClock.adjust(CHECKOUTS_CACHE_TTL_MS);
      expect(yield* checkoutsUnder(root)).toEqual([`${root}/alpha`, `${root}/beta`]);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("readGitCheckoutInfo resolves symlinks before traversing parent segments", () =>
  runOnPath(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const lexical = `${rig.root}/lexical/app`;
      const actual = `${rig.root}/target/app`;
      yield* fs.makeDirectory(`${lexical}/.git`, { recursive: true });
      yield* fs.writeFileString(
        `${lexical}/.git/config`,
        `[remote "origin"]\n\turl = https://github.com/group/lexical.git\n`,
      );
      yield* fs.makeDirectory(`${actual}/.git`, { recursive: true });
      yield* fs.writeFileString(
        `${actual}/.git/config`,
        `[remote "origin"]\n\turl = https://gitlab.example.com/group/actual.git\n`,
      );
      yield* fs.makeDirectory(`${rig.root}/target/child`, { recursive: true });
      yield* fs.symlink(`${rig.root}/target/child`, `${rig.root}/lexical/alias`);

      const info = yield* readGitCheckoutInfo(`${rig.root}/lexical/alias/../app`);
      expect(info?.origin).toEqual(["https://gitlab.example.com/group/actual.git"]);
    }),
  ));

test("interrupting the leader checkoutsUnder scan does not interrupt a concurrent waiter and runs scan once", () =>
  runOnPath(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const root = `${rig.root}/interrupt-projects`;
      yield* realFs.makeDirectory(`${root}/alpha/.git`, { recursive: true });

      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let rootReads = 0;

      const gatedFs: FileSystem.FileSystem = {
        ...realFs,
        readDirectory: (target, options) =>
          target === root
            ? Effect.gen(function* () {
                rootReads += 1;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(gate);
                return yield* realFs.readDirectory(target, options);
              })
            : realFs.readDirectory(target, options),
      };

      yield* Effect.gen(function* () {
        const leader = yield* Effect.forkChild(checkoutsUnder(root));
        yield* Deferred.await(started);

        const waiter = yield* Effect.forkChild(checkoutsUnder(root));
        yield* Effect.yieldNow;

        yield* Fiber.interrupt(leader);
        expect(Exit.hasInterrupts(yield* Fiber.await(leader))).toBe(true);

        yield* Deferred.succeed(gate, undefined);
        expect(yield* Fiber.join(waiter)).toEqual([`${root}/alpha`]);
        expect(rootReads).toBe(1);
      }).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs));
    }),
  ));

test("clearProjectsCache prevents an in-flight pre-clear scan from writing stale results into the cache", () =>
  runOnPath(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const root = `${rig.root}/clear-projects`;
      yield* realFs.makeDirectory(`${root}/alpha/.git`, { recursive: true });

      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let blockFirst = true;

      const gatedFs: FileSystem.FileSystem = {
        ...realFs,
        readDirectory: (target, options) =>
          target === root && blockFirst
            ? Effect.gen(function* () {
                blockFirst = false;
                const snapshot = yield* realFs.readDirectory(target, options);
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(gate);
                return snapshot;
              })
            : realFs.readDirectory(target, options),
      };

      yield* Effect.gen(function* () {
        const stale = yield* Effect.forkChild(checkoutsUnder(root));
        yield* Deferred.await(started);

        yield* realFs.makeDirectory(`${root}/beta/.git`, { recursive: true });
        clearProjectsCache();

        expect(yield* checkoutsUnder(root)).toEqual([`${root}/alpha`, `${root}/beta`]);

        yield* Deferred.succeed(gate, undefined);
        expect(yield* Fiber.join(stale)).toEqual([`${root}/alpha`]);

        expect(yield* checkoutsUnder(root)).toEqual([`${root}/alpha`, `${root}/beta`]);
      }).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs));
    }).pipe(Effect.provide(TestClock.layer())),
  ));
