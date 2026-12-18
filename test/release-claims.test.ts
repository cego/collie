import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer } from "effect";
import { agentsLayer } from "../src/agents";
import { Registry, foundationLayer, registryLayer } from "../src/engine";
import type { HostServices } from "../src/engine";
import { readEnv } from "../src/env";
import { Herdr } from "../src/herdr";
import { Store } from "../src/store";
import { commit, git } from "./shared-branches.test-utils";
import { runEffect } from "./support/effect";

const RELEASE_WORKFLOW = new URL("./fixtures/workflows/release.workflow.ts", import.meta.url)
  .pathname;

const withReleaseRegistry = <A, E>(
  prefix: string,
  body: (projectDir: string) => Effect.Effect<A, E, Registry | Store | HostServices>,
) =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix });
      const projectDir = `${dir}/project`;
      const userDir = `${dir}/user`;
      yield* fs.makeDirectory(projectDir, { recursive: true });
      yield* fs.makeDirectory(userDir, { recursive: true });
      yield* git(projectDir, "init", "-b", "main");
      yield* commit(projectDir, "README.md", "init\n", "init");
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: projectDir });
      const foundation = foundationLayer({ dir, userDir });
      const layer = registryLayer(dir, { placing: { herdr: new Herdr(env), env } }).pipe(
        Layer.provideMerge(
          agentsLayer({
            dir,
            env,
            herdr: new Herdr(env),
            harness: "claude",
            model: "opus",
            permissions: "auto",
            compactAtTokens: 0,
            pollMs: 20,
            collectMs: 60_000,
          }),
        ),
        Layer.provideMerge(foundation),
      );
      return yield* body(projectDir).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

test("Registry.start treats a collie_release_claims row referencing a missing Run ID as replaceable", () =>
  withReleaseRegistry("collie-stale-release-claim-", (projectDir) =>
    Effect.gen(function* () {
      const registry = yield* Registry;
      const store = yield* Store;
      const mr = "gitlab.example.com/mk/app!77";
      yield* store.claimRelease([
        {
          mr,
          project: "project-1",
          task: "task-1",
          request: "stale-release-req",
          run_id: "run-missing-from-store",
          policy: "manual",
          created_at: "2026-12-16T00:00:00Z",
        },
      ]);

      const generation = yield* registry.load(RELEASE_WORKFLOW);
      const started = yield* registry.start({
        generation,
        request: "fresh-release-req",
        project: projectDir,
        input: { mr: `mr:${mr}` },
        handsOver: true,
      });

      const claims = yield* store.releaseClaims([mr]);
      expect(claims).toHaveLength(1);
      expect(claims[0]?.request).toBe("fresh-release-req");
      expect(claims[0]?.run_id).toBe(started.runId);
    }),
  ));

test("Store.retire frees collie_release_claims so Registry.start can immediately start a new Release Run for the same MR", () =>
  withReleaseRegistry("collie-retire-release-claim-", (projectDir) =>
    Effect.gen(function* () {
      const registry = yield* Registry;
      const store = yield* Store;
      const mr = "gitlab.example.com/mk/app!78";
      const generation = yield* registry.load(RELEASE_WORKFLOW);

      const first = yield* registry.start({
        generation,
        request: "first-release-req",
        project: projectDir,
        input: { mr: `mr:${mr}` },
        handsOver: true,
      });
      expect((yield* store.releaseClaims([mr]))[0]?.run_id).toBe(first.runId);

      const gone = yield* store.retire([first.runId], () => Effect.void);
      expect(gone).toEqual([first.runId]);
      expect(yield* store.releaseClaims([mr])).toEqual([]);

      const second = yield* registry.start({
        generation,
        request: "second-release-req",
        project: projectDir,
        input: { mr: `mr:${mr}` },
        handsOver: true,
      });
      expect(second.runId).not.toBe(first.runId);
      const claims = yield* store.releaseClaims([mr]);
      expect(claims).toHaveLength(1);
      expect(claims[0]?.request).toBe("second-release-req");
      expect(claims[0]?.run_id).toBe(second.runId);
    }),
  ));
