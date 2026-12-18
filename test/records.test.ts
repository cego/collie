import { expect, test } from "bun:test";
import * as SqlClient from "effect/sql/SqlClient";
import { Context, Effect, FileSystem, Layer } from "effect";
import { hostDatabase } from "../src/records";
import { runEffect } from "./support/effect";

const EXPECTED_MMAP_BYTES = 64 * 1024 * 1024;

const readMmapSize = (sql: SqlClient.SqlClient) =>
  sql
    .unsafe<{ readonly mmap_size?: number }>("PRAGMA mmap_size")
    .pipe(Effect.map((rows) => rows[0]?.mmap_size));

test("hostDatabase writer connection configures PRAGMA mmap_size to 64 MiB", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "hw-records-mmap-" });
        const writer = yield* Layer.build(Layer.orDie(hostDatabase(stateDir)));
        const mmapSize = yield* readMmapSize(Context.get(writer, SqlClient.SqlClient));
        expect(mmapSize).toBe(EXPECTED_MMAP_BYTES);
        expect(mmapSize).toBeLessThanOrEqual(EXPECTED_MMAP_BYTES);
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
