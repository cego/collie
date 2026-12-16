import { BunServices } from "@effect/platform-bun";
import * as Arr from "effect/Array";
import {
  ConfigProvider,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Metric,
  Option,
  Schema,
  Stream,
  Tracer,
} from "effect";
import { expect, test } from "bun:test";
import {
  activeStreamsGauge,
  agentsAliveGauge,
  boardBuildCount,
  liveRunsGauge,
  passCount,
  processMemoryRss,
  recordBoardBuild,
  recordPass,
  recordRpc,
  recordStreamFirstValue,
  rpcCount,
  startRuntimeMetricsSampler,
  tasksTotalGauge,
  trackActiveStream,
} from "../src/host-metrics";
import {
  DEFAULT_TRACE_MAX_PER_SEC,
  DEFAULT_TRACE_MIN_MS,
  TelemetryFileJson,
  atLeast,
  parseOtlpHeaders,
  readTelemetryFile,
  resolveTelemetryConfig,
  tracingLayer,
} from "../src/tracing";

test("a span shorter than the minimum is not exported, and a longer one with its parent is", () => {
  const ended: Array<{ readonly name: string; readonly sampled: boolean }> = [];
  const recording = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        ended.push({ name: span.name, sampled: span.sampled });
      };
      return span;
    },
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.void.pipe(Effect.withSpan("quick"));
      yield* Effect.sleep("30 millis").pipe(Effect.withSpan("slow"));
    }).pipe(Effect.withSpan("parent"), Effect.withTracer(atLeast(recording, 20))),
  ).then(() =>
    expect(ended).toEqual([
      { name: "quick", sampled: false },
      { name: "slow", sampled: true },
      { name: "parent", sampled: true },
    ]),
  );
});

test("parseOtlpHeaders preserves base64 padding and decodes values", () => {
  expect(
    parseOtlpHeaders("Authorization=ApiKey%20YWJjZA==, X-Custom = foo=bar , , invalid"),
  ).toEqual({
    Authorization: "ApiKey YWJjZA==",
    "X-Custom": "foo=bar",
  });
});

test("resolveTelemetryConfig merges file config with env overrides and honors empty disable", () => {
  expect(resolveTelemetryConfig(null, {})).toBeNull();

  const file = {
    endpoint: "https://apm-server-dev.cego.dk/",
    headers: { Authorization: "ApiKey secret==", "X-File": "1" },
    environment: "dev",
  };

  expect(resolveTelemetryConfig(file, {})).toEqual({
    endpoint: "https://apm-server-dev.cego.dk",
    headers: { Authorization: "ApiKey secret==", "X-File": "1" },
    protocol: "protobuf",
    exportIntervalMs: 15_000,
    traceMinMs: 50,
    traceMaxPerSec: 200,
    logLevel: "Info",
    environment: "dev",
    resourceAttributes: {},
  });

  expect(resolveTelemetryConfig(file, { OTEL_EXPORTER_OTLP_ENDPOINT: "" })).toBeNull();

  expect(
    resolveTelemetryConfig(file, {
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:27686///",
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer%20tok,X-Env=2",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
      COLLIE_TRACE_MIN_MS: "12",
      COLLIE_TRACE_MAX_PER_SEC: "75",
      COLLIE_TELEMETRY_INTERVAL_MS: "5000",
    }),
  ).toEqual({
    endpoint: "http://127.0.0.1:27686",
    headers: { Authorization: "Bearer tok", "X-File": "1", "X-Env": "2" },
    protocol: "json",
    exportIntervalMs: 5000,
    traceMinMs: 12,
    traceMaxPerSec: 75,
    logLevel: "Info",
    environment: "dev",
    resourceAttributes: {},
  });
});

test("readTelemetryFile handles missing, valid, and malformed telemetry.json", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      expect(yield* readTelemetryFile(dir)).toBeNull();

      yield* fs.writeFileString(`${dir}/telemetry.json`, "{not json");
      expect(yield* readTelemetryFile(dir)).toBeNull();

      yield* fs.writeFileString(
        `${dir}/telemetry.json`,
        yield* Schema.encodeEffect(TelemetryFileJson)({
          endpoint: "https://apm-server-dev.cego.dk",
          headers: { Authorization: "ApiKey test" },
          protocol: "protobuf",
        }),
      );
      expect(yield* readTelemetryFile(dir)).toEqual({
        endpoint: "https://apm-server-dev.cego.dk",
        headers: { Authorization: "ApiKey test" },
        protocol: "protobuf",
      });
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  ));

test("host-metrics records board builds, RPCs, passes, streams, and runtime samples", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* recordBoardBuild(42, { liveRuns: 3, tasks: 7, aliveAgents: 2 });
      yield* recordRpc("ping", 8);
      yield* recordStreamFirstValue("board", 15);
      yield* recordPass("git_sync", 120);
      yield* trackActiveStream(Stream.make(1, 2)).pipe(Stream.runDrain);
      yield* startRuntimeMetricsSampler({ sampleIntervalMs: 60_000, lagProbeIntervalMs: 60_000 });

      const snap = yield* Metric.snapshot;
      const byId = new Map(Arr.map(snap, (entry) => [entry.id, entry] as const));
      expect(byId.has(boardBuildCount.id)).toBe(true);
      expect(byId.has(liveRunsGauge.id)).toBe(true);
      expect(byId.has(tasksTotalGauge.id)).toBe(true);
      expect(byId.has(agentsAliveGauge.id)).toBe(true);
      expect(byId.has(rpcCount.id)).toBe(true);
      expect(byId.has(passCount.id)).toBe(true);
      expect(byId.has(processMemoryRss.id)).toBe(true);
      const active = byId.get(activeStreamsGauge.id);
      expect(active?.type === "Gauge" ? active.state.value : -1).toBe(0);
    }).pipe(Effect.scoped),
  ));

test("tracingLayer exports OTLP protobuf metrics, traces, and logs with configured headers", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const seen: Array<{ path: string; contentType: string | null; auth: string | null }> = [];
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            port: 0,
            fetch(req) {
              seen.push({
                path: new URL(req.url).pathname,
                contentType: req.headers.get("content-type"),
                auth: req.headers.get("authorization"),
              });
              return new Response("{}", { status: 200 });
            },
          }),
        ),
        (srv) => Effect.promise(() => srv.stop(true)),
      );
      const configLayer = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${server.port}`,
          OTEL_EXPORTER_OTLP_HEADERS: "Authorization=ApiKey%20testkey==",
          COLLIE_TRACE_MIN_MS: "0",
          COLLIE_TELEMETRY_INTERVAL_MS: "1000",
        }),
      );
      yield* Effect.gen(function* () {
        yield* Effect.logInfo("telemetry smoke log").pipe(Effect.withSpan("telemetry.smoke"));
        yield* recordRpc("smoke", 5);
      }).pipe(
        Effect.provide(
          tracingLayer("test-0.0.1").pipe(
            Layer.provide(Layer.merge(BunServices.layer, configLayer)),
          ),
        ),
      );
      const paths = new Set(Arr.map(seen, (req) => req.path));
      expect(paths.has("/v1/traces")).toBe(true);
      expect(paths.has("/v1/logs")).toBe(true);
      expect(paths.has("/v1/metrics")).toBe(true);
      for (const req of seen) {
        expect(req.auth).toBe("ApiKey testkey==");
        expect(req.contentType).toContain("application/x-protobuf");
      }
    }).pipe(Effect.scoped),
  ));

test("DEFAULT_TRACE_MIN_MS and DEFAULT_TRACE_MAX_PER_SEC protect against telemetry storms", () => {
  expect(DEFAULT_TRACE_MIN_MS).toBe(50);
  expect(DEFAULT_TRACE_MAX_PER_SEC).toBe(200);
});

test("a failed or defecting span shorter than the minimum is still exported, while pure interrupts are filtered", () => {
  const ended: Array<{ readonly name: string; readonly sampled: boolean }> = [];
  const recording = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        ended.push({ name: span.name, sampled: span.sampled });
      };
      return span;
    },
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.fail("boom").pipe(Effect.withSpan("fast-fail"), Effect.exit);
      yield* Effect.die("crash").pipe(Effect.withSpan("fast-defect"), Effect.exit);
      yield* Effect.interrupt.pipe(Effect.withSpan("fast-interrupted"), Effect.exit);
      yield* Effect.void.pipe(Effect.withSpan("fast-ok"));
    }).pipe(Effect.withTracer(atLeast(recording, 5000))),
  ).then(() =>
    expect(ended).toEqual([
      { name: "fast-fail", sampled: true },
      { name: "fast-defect", sampled: true },
      { name: "fast-interrupted", sampled: false },
      { name: "fast-ok", sampled: false },
    ]),
  );
});

test("maxPerSecond caps non-error spans per second while still exporting failed spans", () => {
  const ended: Array<{ readonly name: string; readonly sampled: boolean }> = [];
  const recording = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        ended.push({ name: span.name, sampled: span.sampled });
      };
      return span;
    },
  });
  const filtered = atLeast(recording, 0, { maxPerSecond: 2 });
  const start = 1_000_000_000n;

  const emit = (name: string, endNs: bigint, exit: Exit.Exit<unknown, unknown>) => {
    const span = filtered.span({
      name,
      parent: Option.none(),
      annotations: Context.empty(),
      links: [],
      startTime: start,
      kind: "internal",
      root: true,
      sampled: true,
    });
    span.end(endNs, exit);
  };

  emit("ok-1", start + 1_000_000n, Exit.void);
  emit("ok-2", start + 2_000_000n, Exit.void);
  emit("ok-3-capped", start + 3_000_000n, Exit.void);
  emit("err-never-capped", start + 4_000_000n, Exit.fail("boom"));
  emit("ok-next-sec", start + 1_000_000_000n, Exit.void);

  expect(ended).toEqual([
    { name: "ok-1", sampled: true },
    { name: "ok-2", sampled: true },
    { name: "ok-3-capped", sampled: false },
    { name: "err-never-capped", sampled: true },
    { name: "ok-next-sec", sampled: true },
  ]);
});
