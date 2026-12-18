import { expect, test } from "bun:test";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Str from "effect/String";
import { Context, Effect, FileSystem, Layer } from "effect";
import { hostDatabase, recordsAt, recordsLayer } from "../src/records";
import { makeRunModel } from "../src/run-model";
import { RunRecords } from "../src/run-records";
import { HeldRecords, StoreWrites, withHeldBatch } from "../src/store-writes";
import { runEffect } from "./support/effect";
import { isVersionProbe } from "./support/records";

const EXPECTED_MMAP_BYTES = 64 * 1024 * 1024;

const readMmapSize = (sql: SqlClient.SqlClient) =>
  sql
    .unsafe<{ readonly mmap_size?: number }>("PRAGMA mmap_size")
    .pipe(Effect.map((rows) => rows[0]?.mmap_size));

const readSynchronous = (sql: SqlClient.SqlClient) =>
  sql
    .unsafe<{ readonly synchronous?: number }>("PRAGMA synchronous")
    .pipe(Effect.map((rows) => rows[0]?.synchronous));

const captureStatements = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const statements: Array<string> = [];
    let probes = 0;
    const value = yield* effect.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          if (isVersionProbe(statement)) {
            probes += 1;
          } else {
            statements.push(Str.trim(statement.compile()[0]));
          }
          return statement;
        }),
      ),
    );
    return { value, statements, probes };
  });

test("hostDatabase writer connection configures PRAGMA mmap_size to 64 MiB", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "hw-records-mmap-" });
        const writer = yield* Layer.build(Layer.orDie(hostDatabase(stateDir)));
        const sql = Context.get(writer, SqlClient.SqlClient);
        const mmapSize = yield* readMmapSize(sql);
        const synchronous = yield* readSynchronous(sql);
        expect(mmapSize).toBe(EXPECTED_MMAP_BYTES);
        expect(mmapSize).toBeLessThanOrEqual(EXPECTED_MMAP_BYTES);
        expect(synchronous).toBe(1);
      }),
    ),
  ));

test("hostDatabase read-only connections configure PRAGMA mmap_size to 64 MiB alongside the writer", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "hw-records-mmap-ro-" });
        const writer = yield* Layer.build(Layer.orDie(hostDatabase(stateDir)));
        yield* Context.get(
          writer,
          SqlClient.SqlClient,
        )`CREATE TABLE probe (id INTEGER PRIMARY KEY)`;
        const readerA = yield* Layer.build(Layer.orDie(hostDatabase(stateDir, { readonly: true })));
        const readerB = yield* Layer.build(Layer.orDie(hostDatabase(stateDir, { readonly: true })));

        const writerMmap = yield* readMmapSize(Context.get(writer, SqlClient.SqlClient));
        const readerAMmap = yield* readMmapSize(Context.get(readerA, SqlClient.SqlClient));
        const readerBMmap = yield* readMmapSize(Context.get(readerB, SqlClient.SqlClient));

        expect(writerMmap).toBe(EXPECTED_MMAP_BYTES);
        expect(readerAMmap).toBe(EXPECTED_MMAP_BYTES);
        expect(readerBMmap).toBe(EXPECTED_MMAP_BYTES);
        expect(readerAMmap).toBeLessThanOrEqual(EXPECTED_MMAP_BYTES);
        expect(readerBMmap).toBeLessThanOrEqual(EXPECTED_MMAP_BYTES);
      }),
    ),
  ));

test("hostDatabase issues one PRAGMA mmap_size statement and zero data_version probes on open", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "hw-records-budget-" });

        const writerOpen = yield* captureStatements(
          Layer.build(Layer.orDie(hostDatabase(stateDir))),
        );
        expect(writerOpen.statements).toEqual([
          "PRAGMA synchronous = NORMAL",
          `PRAGMA mmap_size = ${EXPECTED_MMAP_BYTES}`,
        ]);
        expect(writerOpen.probes).toBe(0);

        const writerSql = Context.get(writerOpen.value, SqlClient.SqlClient);
        yield* writerSql`CREATE TABLE probe (id INTEGER PRIMARY KEY)`;

        const readerOpen = yield* captureStatements(
          Layer.build(Layer.orDie(hostDatabase(stateDir, { readonly: true }))),
        );
        expect(readerOpen.statements).toEqual([`PRAGMA mmap_size = ${EXPECTED_MMAP_BYTES}`]);
        expect(readerOpen.probes).toBe(0);

        const readerSql = Context.get(readerOpen.value, SqlClient.SqlClient);
        const writerRead = yield* captureStatements(
          writerSql<{ readonly n: number }>`SELECT count(*) AS n FROM probe`,
        );
        const readerRead = yield* captureStatements(
          readerSql<{ readonly n: number }>`SELECT count(*) AS n FROM probe`,
        );
        expect(writerRead.statements).toHaveLength(1);
        expect(writerRead.probes).toBe(0);
        expect(readerRead.statements).toHaveLength(1);
        expect(readerRead.probes).toBe(0);
      }),
    ),
  ));

test("warm held reads over hostDatabase writer and read-only connections stay within the SQL and data_version probe budget", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "hw-records-held-" });
        const runs = ["run-a", "run-b", "run-c", "run-d", "run-e"];

        const writerModel = yield* makeRunModel(stateDir, "installation");
        writerModel.hold(new Set(runs));
        const writerBuilt = yield* Layer.build(recordsAt(stateDir)).pipe(
          Effect.provideService(StoreWrites, writerModel.wrote),
          Effect.provideService(HeldRecords, writerModel.heldRecords),
        );
        const writerRecords = Context.get(writerBuilt, RunRecords);

        for (const run of runs) {
          yield* writerRecords.append(run, "steps.jsonl", ['{"kind":"enter"}']);
          yield* writerRecords.put(run, "intent.json", '{"version":1}');
        }

        const readerModel = yield* makeRunModel(stateDir, "installation");
        readerModel.hold(new Set(runs));
        const readerLayer = recordsLayer.pipe(
          Layer.provideMerge(Layer.orDie(hostDatabase(stateDir, { readonly: true }))),
          Layer.provideMerge(Reactivity.layer),
        );
        const readerBuilt = yield* Layer.build(readerLayer).pipe(
          Effect.provideService(HeldRecords, readerModel.heldRecords),
        );

        const warmPass = Effect.gen(function* () {
          const records = yield* RunRecords;
          return yield* withHeldBatch(
            Effect.gen(function* () {
              for (const run of runs) {
                yield* records.lines(run, "steps.jsonl");
                yield* records.fact(run, "intent.json");
                yield* records.control("hold", run);
              }
              yield* records.linesOf(runs, "steps.jsonl");
              yield* records.factsOf(runs, "intent.json");
            }),
          );
        });

        const writerWarm = warmPass.pipe(
          Effect.provide(writerBuilt),
          Effect.provideService(HeldRecords, writerModel.heldRecords),
        );
        const readerWarm = warmPass.pipe(
          Effect.provide(readerBuilt),
          Effect.provideService(HeldRecords, readerModel.heldRecords),
        );

        yield* writerWarm;
        yield* readerWarm;

        const writerBudget = yield* captureStatements(writerWarm);
        expect(writerBudget.statements).toEqual([]);
        expect(writerBudget.probes).toBeGreaterThanOrEqual(1);
        expect(writerBudget.probes).toBeLessThanOrEqual(2);

        const readerBudget = yield* captureStatements(readerWarm);
        expect(readerBudget.statements).toEqual([]);
        expect(readerBudget.probes).toBeGreaterThanOrEqual(1);
        expect(readerBudget.probes).toBeLessThanOrEqual(2);
      }),
    ),
  ));
