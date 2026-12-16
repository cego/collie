import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import { Duration, Effect, FileSystem, Option, Tracer } from "effect";
import {
  CheckProcesses,
  encodeCheckRecord,
  endAllWithin,
  hostCheckProcesses,
} from "../src/check-processes";
import type { CheckProcessesApi, CheckRecord } from "../src/check-processes";
import { checkFiles } from "../src/check-supervisor";
import { RUNNING_CHECK, RunRecords } from "../src/run-records";
import { runEffect } from "./support/effect";

interface RecordedSpan {
  readonly name: string;
  readonly traceId: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
}

const makeRecorder = () => {
  const spans: Array<RecordedSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push({ name: span.name, traceId: span.traceId, parent: span.parent });
      return span;
    },
  });
  return { tracer, spans };
};

test("claiming a taken-over check detaches its exit polling loop and background watcher from parent spans", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const records = yield* RunRecords;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-check-trace-" });
      const state = `${root}/state`;
      const outputDir = `${state}/check-output`;
      yield* fs.makeDirectory(outputDir, { recursive: true });

      const previousHost = { pid: process.pid + 1, started: "previous-host" };
      const checkId = "run-1@1000-deadbeef";
      const record: CheckRecord = {
        id: checkId,
        run: "run-1",
        name: "lint",
        by: "agent",
        leader: { pid: 999_999_999, started: "gone-leader", group: 999_999_999 },
        host: previousHost,
        started: "2026-12-15T12:00:00.000Z",
      };
      yield* records.setControl(RUNNING_CHECK, "", encodeCheckRecord(record), checkId);
      const files = checkFiles(outputDir, checkId);
      yield* fs.writeFileString(files.exit, "0\n");

      const observedParents: Array<Option.Option<Tracer.AnySpan>> = [];
      const observingFs: FileSystem.FileSystem = {
        ...fs,
        readFileString: (path, encoding) =>
          Effect.gen(function* () {
            if (path === files.exit) {
              const parent = yield* Effect.option(Effect.currentParentSpan);
              observedParents.push(parent);
            }
            return yield* fs.readFileString(path, encoding);
          }),
      };

      const { tracer, spans } = makeRecorder();
      const checks = yield* hostCheckProcesses({
        dir: state,
        installation: "check-trace-test",
        sweep: false,
        kill: () => {},
        handedOver: { host: previousHost, checks: [checkId] },
      }).pipe(Effect.provideService(FileSystem.FileSystem, observingFs), Effect.withTracer(tracer));

      const exitCode = yield* Effect.scoped(
        Effect.gen(function* () {
          const claimed = yield* checks.claim(checkId);
          expect(claimed).not.toBeNull();
          return yield* claimed!.exit;
        }),
      ).pipe(Effect.withSpan("startup-parent"), Effect.withTracer(tracer));

      expect(exitCode).toBe(0);
      const parent = Option.getOrThrow(Arr.findFirst(spans, (s) => s.name === "startup-parent"));

      expect(observedParents.length).toBeGreaterThanOrEqual(1);
      for (const observed of observedParents) {
        expect(Option.isNone(observed)).toBe(true);
      }
      for (const span of spans) {
        if (span.name !== "startup-parent" && span.name !== "CheckProcesses.host") {
          expect(span.traceId).not.toBe(parent.traceId);
        }
      }
    }),
  ));

test("endAllWithin detaches its forked shutdown fiber from any active parent span", () =>
  runEffect(
    Effect.gen(function* () {
      const { tracer, spans } = makeRecorder();
      const fakeChecks: CheckProcessesApi = {
        ...CheckProcesses.defaultValue(),
        endAll: Effect.void.pipe(Effect.withSpan("fake.endAll"), Effect.as([])),
        killEnded: Effect.void.pipe(Effect.withSpan("fake.killEnded")),
      };

      yield* endAllWithin(fakeChecks, Duration.millis(20), () => Effect.void).pipe(
        Effect.withSpan("shutdown-parent"),
        Effect.withTracer(tracer),
      );

      const parent = Option.getOrThrow(Arr.findFirst(spans, (s) => s.name === "shutdown-parent"));
      const endAllSpan = Option.getOrThrow(Arr.findFirst(spans, (s) => s.name === "fake.endAll"));
      expect(Option.isNone(endAllSpan.parent)).toBe(true);
      expect(endAllSpan.traceId).not.toBe(parent.traceId);
    }),
  ));
