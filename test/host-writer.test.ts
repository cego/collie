import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Context, Effect, Fiber, FileSystem, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Herdr } from "../src/herdr";
import { agentsLayer } from "../src/agents";
import { runningChecks } from "../src/check-processes";
import { evidenceDir, Registry, registryLayer } from "../src/engine";
import type { KeptViews } from "../src/engine";
import { hostChecks, hostFoundation, writerLayer } from "../src/host";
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

test("a check's writes through the host commit only on the writer, each naming its own Run, and move only that Run's kept view at its start and its end", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* RunModel;
      const named: Array<ReadonlyArray<string>> = [];
      const told = (runs: ReadonlyArray<string>) => {
        named.push(runs);
        model.wrote(runs);
      };
      const writer = yield* Layer.build(writerLayer(dir()));
      const checks = yield* hostChecks(
        { dir: dir(), installation: "installation", sweep: false },
        writer,
        told,
      );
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
        const held = `${rig.root}/held`;
        yield* exec(["mkfifo", held]);
        yield* updateApproved(evidenceDir(dir(), checked!), () => [
          { name: "unit", executable: "/bin/sh", argv: ["-c", 'read line < "$0"', held], cwd: "." },
        ]);
        const kept: KeptViews = { revision: model.factsAt, views: new Map() };
        const viewed = () =>
          registry
            .views(null, model.reading, kept)
            .pipe(
              Effect.map((views) => new Map(Arr.map(views, (view) => [view.runId, view] as const))),
            );
        yield* until(
          viewed,
          (views) =>
            views.size === 2 &&
            Arr.every([...views.values()], (view) => view.status.status === "complete"),
        );
        const before = yield* viewed();
        const version = yield* dataVersion(writer);
        named.length = 0;

        const verifying = yield* (yield* Host)
          .verify({ runId: checked!, name: "unit", cwd: rig.projectDir })
          .pipe(Effect.orDie, Effect.forkScoped);
        yield* until(
          () => runningChecks,
          (rows) => Arr.some(rows, (row) => row.run === checked),
        );
        const running = yield* viewed();
        expect(running.get(other!)).toBe(before.get(other!));
        expect(running.get(checked!)).not.toBe(before.get(checked!));

        yield* exec(["sh", "-c", 'echo go > "$0"', held]);
        yield* Fiber.join(verifying);
        // WARNING: longer than any poll a second connection's commit could wake.
        yield* Effect.sleep("1 second");
        const ended = yield* viewed();
        expect(ended.get(other!)).toBe(before.get(other!));
        expect(ended.get(checked!)).not.toBe(running.get(checked!));

        expect(yield* dataVersion(writer)).toBe(version);
        expect(named.length).toBeGreaterThan(0);
        expect(named).toEqual(Arr.map(named, () => [checked!]));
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
            Layer.provideMerge(
              hostFoundation({ dir: dir(), userDir: rig.userDir }, writer, checks),
            ),
          ),
        ),
        Effect.provideContext(writer),
        Effect.provideService(StoreWrites, told),
      );
    }).pipe(Effect.provide(runModelLayer(dir(), "installation")), Effect.scoped),
  ));
