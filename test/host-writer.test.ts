import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Context, Effect, Fiber, FileSystem, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Herdr } from "../src/herdr";
import { agentsLayer } from "../src/agents";
import { runningChecks } from "../src/check-processes";
import { RUNNING_CHECK } from "../src/run-records";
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

const atWriter = (writer: Context.Context<SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const sql = Context.get(writer, SqlClient.SqlClient);
    const [version] = yield* sql<{ readonly data_version: number }>`PRAGMA data_version`;
    const [own] = yield* sql<{ readonly changes: number; readonly checks: number }>`
      SELECT total_changes() AS changes,
        (SELECT count(*) FROM collie_controls WHERE control = ${RUNNING_CHECK}) AS checks
    `;
    return { version: version!.data_version, changes: own!.changes, checks: own!.checks };
  }).pipe(Effect.orDie);

test("a check's writes through the host commit only on the writer, each naming its own Run, and move only that Run's kept view at its start and its end", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* RunModel;
      const writer = yield* Layer.build(writerLayer(dir()));
      const told: Array<{
        readonly runs: ReadonlyArray<string>;
        readonly version: number;
        readonly changes: number;
        readonly checks: number;
      }> = [];
      const checks = yield* hostChecks(
        { dir: dir(), installation: "installation", sweep: false },
        writer,
        (runs) => {
          // WARNING: read in the writer's own call, so each write is seen on the connection that made it.
          told.push({ runs, ...Effect.runSyncWith(writer)(atWriter(writer)) });
          model.wrote(runs);
        },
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
        const kept: KeptViews = { revision: model.factsAt, views: new Map() };
        const viewed = () =>
          registry
            .scoped({ _tag: "live" }, model.reading, kept)
            .pipe(
              Effect.map((views) => new Map(Arr.map(views, (view) => [view.runId, view] as const))),
            );
        yield* until(
          viewed,
          (views) =>
            views.size === 2 &&
            Arr.every([...views.values()], (view) => view.status.status === "complete"),
        );
        const since = yield* atWriter(writer);
        const onlyTheWriter = () => {
          expect(told.length).toBeGreaterThan(0);
          Arr.reduce(told, since.changes, (changes, write) => {
            expect(write.version).toBe(since.version);
            expect(write.changes).toBeGreaterThan(changes);
            return write.changes;
          });
          expect(Arr.map(told, (write) => write.runs)).toEqual(Arr.map(told, () => [checked!]));
        };

        const before = yield* viewed();
        told.length = 0;
        const recording = yield* checks
          .run(
            { run: checked!, name: "unit", by: "collie" },
            { executable: "/bin/sh", argv: ["-c", 'read line < "$0"', held], cwd: rig.projectDir },
          )
          .pipe(
            Effect.flatMap((handle) => handle.collected(handle.exit)),
            Effect.scoped,
            Effect.orDie,
            Effect.forkScoped,
          );
        yield* until(
          () => runningChecks,
          (rows) => Arr.some(rows, (row) => row.run === checked),
        );
        const recorded = yield* viewed();
        expect(recorded.get(other!)).toBe(before.get(other!));
        expect(recorded.get(checked!)).not.toBe(before.get(checked!));
        expect(Arr.map(told, (write) => write.checks)).toEqual([1]);

        yield* exec(["sh", "-c", 'echo go > "$0"', held]);
        yield* Fiber.join(recording);
        yield* until(
          () => runningChecks,
          (rows) => rows.length === 0,
        );
        const removed = yield* viewed();
        expect(removed.get(other!)).toBe(before.get(other!));
        expect(removed.get(checked!)).not.toBe(recorded.get(checked!));
        expect(Arr.map(told, (write) => write.checks)).toEqual([1, 0]);
        onlyTheWriter();

        told.length = 0;
        yield* updateApproved(evidenceDir(dir(), checked!), () => [
          { name: "unit", executable: "/usr/bin/true", argv: [], cwd: "." },
        ]);
        yield* (yield* Host)
          .verify({ runId: checked!, name: "unit", cwd: rig.projectDir })
          .pipe(Effect.orDie);
        // WARNING: longer than any poll a second connection's commit could wake.
        yield* Effect.sleep("1 second");
        const verified = yield* viewed();
        expect(verified.get(other!)).toBe(before.get(other!));
        expect(verified.get(checked!)).not.toBe(removed.get(checked!));
        expect(Arr.some(told, (write) => write.checks === 1)).toBe(true);
        onlyTheWriter();
        expect((yield* atWriter(writer)).version).toBe(since.version);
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
        Effect.provideService(StoreWrites, model.wrote),
      );
    }).pipe(Effect.provide(runModelLayer(dir(), "installation")), Effect.scoped),
  ));
