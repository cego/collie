import { expect, test } from "bun:test";
import { Duration, Effect, FileSystem, Layer } from "effect";
import {
  encodeCheckRecord,
  endAllWithin,
  hostCheckProcesses,
  runningChecks,
} from "../src/check-processes";
import { hostChecks, onLeftoversRun, writerLayer } from "../src/host";
import { groupOf, startedOf } from "../src/processes";
import { RUNNING_CHECK, RunRecords, runRecordsLayer } from "../src/run-records";
import { StoreWrites } from "../src/store-writes";
import { encodeVerifying, VERIFYING, verifyingOf } from "../src/verify";
import { runEffect } from "./support/effect";

const refuses = new URL("./fixtures/checks/refuses.sh", import.meta.url).pathname;

const marker = (name: string, pass: "check" | "ci" | "finish" = "check", started?: string) =>
  encodeVerifying({
    name,
    executable: "bun",
    argv: ["test"],
    pass,
    round: null,
    revision: "abc123",
    base: null,
    started: started ?? "2026-11-16T08:00:00.000Z",
  });

const recordsFor = (state: string) =>
  Effect.gen(function* () {
    const writer = yield* Layer.build(writerLayer(state));
    const told = () => undefined;
    const records = yield* Layer.build(
      runRecordsLayer.pipe(
        Layer.provide(Layer.succeedContext(writer)),
        Layer.provide(Layer.succeed(StoreWrites, told)),
      ),
    );
    const runRecords = yield* RunRecords.pipe(Effect.provideContext(records));
    return { writer, told, records, runRecords };
  });

test("hostChecks clears stale local VERIFYING markers without a live RUNNING_CHECK while preserving live ones", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped({ prefix: "collie-stale-verifying-" });
      const { writer, told, records, runRecords } = yield* recordsFor(state);

      yield* runRecords.setControl(VERIFYING, "run-stale-local", marker("unit", "check"));
      yield* runRecords.setControl(VERIFYING, "run-stale-ci", marker("ci-job", "ci"));
      yield* runRecords.setControl(VERIFYING, "run-live", marker("unit", "check"));
      const liveRecord = encodeCheckRecord({
        id: "chk-live",
        run: "run-live",
        name: "unit",
        pass: "check",
        by: "collie",
        leader: {
          pid: process.pid,
          started: (yield* startedOf(process.pid)) ?? "now",
          group: (yield* groupOf(process.pid)) ?? process.pid,
        },
        host: { pid: process.pid, started: (yield* startedOf(process.pid)) ?? "now" },
        started: "2026-11-16T08:00:00.000Z",
      });
      yield* runRecords.setControl(RUNNING_CHECK, "", liveRecord, "chk-live", "run-live");

      yield* hostChecks(
        {
          dir: state,
          installation: `stale-verifying-test-${process.pid}`,
          sweep: false,
        },
        writer,
        told,
      );

      expect(yield* verifyingOf("run-stale-local").pipe(Effect.provideContext(records))).toBeNull();
      expect(yield* verifyingOf("run-stale-ci").pipe(Effect.provideContext(records))).toBeNull();
      expect(yield* verifyingOf("run-live").pipe(Effect.provideContext(records))).not.toBeNull();
      expect(
        (yield* runningChecks.pipe(Effect.provideContext(records))).map((one) => one.run),
      ).toEqual(["run-live"]);
    }).pipe(Effect.scoped),
  ));

test("onLeftoversRun clears VERIFYING even when marker.started is newer than leftover.started and runDir is absent", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped({ prefix: "collie-leftover-verifying-" });
      const { records, runRecords } = yield* recordsFor(state);

      // Claimed handover publishes a newer marker.started than the original leftover.started.
      yield* runRecords.setControl(
        VERIFYING,
        "run-claimed",
        marker("unit", "check", "2026-11-16T09:00:00.000Z"),
      );

      yield* onLeftoversRun(state)(
        {
          id: "chk-old",
          run: "run-claimed",
          name: "unit",
          pass: "check",
          leader: { pid: 999999, started: "old", group: 999999 },
          recorded: true,
          host: { pid: 999998, started: "old" },
          started: Date.parse("2026-11-16T08:00:00.000Z"),
        },
        "already exited",
        "check unit already exited",
      ).pipe(Effect.provideContext(records));

      expect(yield* verifyingOf("run-claimed").pipe(Effect.provideContext(records))).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("killEnded clears matching VERIFYING marker when bounded shutdown force-kills a check", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped({ prefix: "collie-killended-verifying-" });
      const { records, runRecords } = yield* recordsFor(state);

      yield* runRecords.setControl(VERIFYING, "run-refuse", marker("stubborn", "check"));
      const checks = yield* hostCheckProcesses({
        dir: state,
        installation: `killended-verifying-${process.pid}`,
        sweep: false,
      }).pipe(Effect.provideContext(records));

      const started = yield* checks.run(
        { run: "run-refuse", name: "stubborn", pass: { pass: "check" }, by: "collie" },
        { executable: "sh", argv: [refuses, state], cwd: state },
      );
      expect(yield* started.pid).not.toBeNull();

      yield* endAllWithin(checks, Duration.millis(300), () => Effect.void);

      expect(yield* verifyingOf("run-refuse").pipe(Effect.provideContext(records))).toBeNull();
      expect(yield* runningChecks.pipe(Effect.provideContext(records))).toEqual([]);
    }).pipe(Effect.scoped),
  ));
