import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Context, Effect, FileSystem, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Herdr } from "../src/herdr";
import { agentsLayer } from "../src/agents";
import { CheckProcesses } from "../src/check-processes";
import { evidenceDir, foundationLayer, Registry, registryLayer } from "../src/engine";
import type { KeptViews } from "../src/engine";
import { hostChecks, writerLayer } from "../src/host";
import { RunModel, runModelLayer } from "../src/run-model";
import { Host } from "../src/sdk";
import { Store } from "../src/store";
import { StoreWrites } from "../src/store-writes";
import { updateApproved } from "../src/verify-spec";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures } from "./support/host";
import { Rig } from "./support/recorder";
import { until } from "./support/host";

const ROOT = new URL("../", import.meta.url).pathname;

let rig: Rig;

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(rig.projectDir, { recursive: true });
      yield* installFakeSkills(rig.root);
      for (const args of [
        ["init", "-q"],
        ["config", "user.email", "t@example.com"],
        ["config", "user.name", "t"],
        ["commit", "-q", "--allow-empty", "-m", "first"],
      ]) {
        yield* exec(["git", ...args], { cwd: rig.projectDir });
      }
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const env = () => rig.pluginEnv({ COLLIE_ROOT: ROOT });
const dir = () => env().stateDir;

const dataVersion = (writer: Context.Context<SqlClient.SqlClient>) =>
  Context.get(writer, SqlClient.SqlClient)<{
    readonly data_version: number;
  }>`PRAGMA data_version`.pipe(
    Effect.map((rows) => rows[0]?.data_version),
    Effect.orDie,
  );

test("a check run through the host commits only on the writer and moves only its own Run's kept view", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* RunModel;
      const named: Array<string> = [];
      const told = (runs: ReadonlyArray<string>) => {
        named.push(...runs);
        model.wrote(runs);
      };
      yield* Effect.gen(function* () {
        const writer = yield* Layer.build(writerLayer(dir()));
        const checks = yield* hostChecks({
          dir: dir(),
          installation: "installation",
          sweep: false,
        }).pipe(Effect.provideContext(writer));
        yield* Effect.gen(function* () {
          const registry = yield* Registry;
          const store = yield* Store;
          const quiet = yield* registry.load(`${fixtures}/quiet.workflow.ts`);
          const runs = yield* Effect.forEach(["checked", "other"], (request) =>
            registry.start({
              generation: quiet,
              request,
              project: rig.projectDir,
              input: {},
              text: {},
              task: null,
            }),
          );
          const [checked, other] = Arr.map(runs, (one) => one.runId);
          yield* updateApproved(evidenceDir(dir(), checked!), () => [
            { name: "unit", executable: "/usr/bin/true", argv: [], cwd: "." },
          ]);
          const kept: KeptViews = { revision: model.factsAt, views: new Map() };
          const viewed = () => registry.views(null, model.reading, kept);
          yield* until(
            viewed,
            (views) =>
              views.length === 2 && Arr.every(views, (view) => view.status.status === "complete"),
          );
          const before = new Map(Arr.map(yield* viewed(), (view) => [view.runId, view] as const));
          const version = yield* dataVersion(writer);
          named.length = 0;

          yield* (yield* Host)
            .verify({ runId: checked!, name: "unit", cwd: rig.projectDir })
            .pipe(Effect.orDie);
          // WARNING: longer than any poll a second connection's commit could wake.
          yield* Effect.sleep("1 second");

          const after = new Map(Arr.map(yield* viewed(), (view) => [view.runId, view] as const));
          expect(yield* dataVersion(writer)).toBe(version);
          expect([...new Set(named)]).toEqual([checked!]);
          expect(after.get(other!)).toBe(before.get(other!));
          expect(after.get(checked!)).not.toBe(before.get(checked!));
          expect(yield* store.run(other!)).not.toBeNull();
        }).pipe(
          Effect.provide(
            registryLayer(dir(), {
              placing: { herdr: new Herdr(env()), env: env() },
              keep: { revision: model.factsAt, reading: model.reading },
            }).pipe(
              Layer.provideMerge(
                agentsLayer({
                  dir: dir(),
                  env: env(),
                  herdr: new Herdr(env()),
                  harness: "claude",
                  model: "opus",
                  permissions: "auto",
                  compactAtTokens: 0,
                  pollMs: 20,
                  collectMs: 60_000,
                }),
              ),
              Layer.provideMerge(foundationLayer({ dir: dir(), userDir: rig.userDir, writer })),
              Layer.provideMerge(Layer.succeed(CheckProcesses, checks)),
            ),
          ),
          Effect.provideContext(writer),
        );
      }).pipe(Effect.provideService(StoreWrites, told));
    }).pipe(Effect.provide(runModelLayer(dir(), "installation")), Effect.scoped),
  ));
