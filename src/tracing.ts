import { hostname } from "node:os";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { pipe } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as LogLevel from "effect/LogLevel";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Rec from "effect/Record";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as OtlpLogger from "effect/observability/OtlpLogger";
import * as OtlpMetrics from "effect/observability/OtlpMetrics";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import { currentEnv } from "./env";
import { startRuntimeMetricsSampler } from "./host-metrics";

export const TELEMETRY_FILE = "telemetry.json";
export const DEFAULT_EXPORT_INTERVAL_MS = 15_000;
export const DEFAULT_TRACE_MIN_MS = 50;
export const DEFAULT_TRACE_MAX_PER_SEC = 200;
export const DEFAULT_LOG_LEVEL = "Info" as const;
export const DEFAULT_PROTOCOL = "protobuf" as const;
export const DEFAULT_ENVIRONMENT = "dev" as const;

export const TelemetryProtocolSchema = Schema.Literals(["protobuf", "json"]);
export type TelemetryProtocol = typeof TelemetryProtocolSchema.Type;

export const TelemetryLogLevelSchema = Schema.Literals([
  "Trace",
  "Debug",
  "Info",
  "Warn",
  "Error",
  "Fatal",
]);
export type TelemetryLogLevel = typeof TelemetryLogLevelSchema.Type;

export const TelemetryFileSchema = Schema.Struct({
  endpoint: Schema.String,
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  protocol: Schema.optionalKey(TelemetryProtocolSchema),
  exportIntervalMs: Schema.optionalKey(Schema.Finite),
  traceMinMs: Schema.optionalKey(Schema.Finite),
  traceMaxPerSec: Schema.optionalKey(Schema.Finite),
  logLevel: Schema.optionalKey(TelemetryLogLevelSchema),
  environment: Schema.optionalKey(Schema.String),
  resourceAttributes: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
  ),
});
export type TelemetryFile = typeof TelemetryFileSchema.Type;
export const TelemetryFileJson = Schema.fromJsonString(TelemetryFileSchema);

export type HeaderMap = Record<string, string>;
export type ResourceAttributeMap = Record<string, string | number | boolean>;

export interface ResolvedTelemetryConfig {
  readonly endpoint: string;
  readonly headers: Readonly<HeaderMap>;
  readonly protocol: TelemetryProtocol;
  readonly exportIntervalMs: number;
  readonly traceMinMs: number;
  readonly traceMaxPerSec: number;
  readonly logLevel: TelemetryLogLevel;
  readonly environment: string;
  readonly resourceAttributes: Readonly<Record<string, string | number | boolean>>;
}

export function parseOtlpHeaders(raw: string) {
  const result: HeaderMap = {};
  for (const part of pipe(raw, Str.split(","))) {
    const trimmed = pipe(part, Str.trim);
    if (trimmed === "") {
      continue;
    }
    const eq = Option.getOrElse(pipe(trimmed, Str.indexOf("=")), () => -1);
    if (eq <= 0) {
      continue;
    }
    const key = pipe(trimmed, Str.slice(0, eq), Str.trim);
    const rawValue = pipe(trimmed, Str.slice(eq + 1), Str.trim);
    if (key === "") {
      continue;
    }
    let value: string;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      value = rawValue;
    }
    result[key] = value;
  }
  return result;
}

function parseProtocol(raw: string | undefined) {
  if (raw === undefined) {
    return undefined;
  }
  const normalized = pipe(raw, Str.trim, Str.toLowerCase);
  if (normalized === "json" || normalized === "http/json") {
    return "json" as const;
  }
  if (normalized === "protobuf" || normalized === "http/protobuf") {
    return "protobuf" as const;
  }
  return undefined;
}

function parsePositiveNumber(raw: string | undefined) {
  if (raw === undefined || pipe(raw, Str.trim) === "") {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function stripTrailingSlashes(url: string) {
  let out = pipe(url, Str.trim);
  while (pipe(out, Str.endsWith("/"))) {
    out = pipe(out, Str.slice(0, out.length - 1));
  }
  return out;
}

export function resolveTelemetryConfig(
  file: TelemetryFile | null,
  env: Readonly<Record<string, string | undefined>>,
) {
  const envEndpoint = env["OTEL_EXPORTER_OTLP_ENDPOINT"];
  if (envEndpoint !== undefined && pipe(envEndpoint, Str.trim) === "") {
    return null;
  }
  const rawEndpoint = envEndpoint ?? file?.endpoint;
  if (rawEndpoint === undefined || pipe(rawEndpoint, Str.trim) === "") {
    return null;
  }
  const endpoint = stripTrailingSlashes(rawEndpoint);
  const envHeaders = env["OTEL_EXPORTER_OTLP_HEADERS"];
  const headers: HeaderMap = {};
  if (file?.headers !== undefined) {
    Object.assign(headers, file.headers);
  }
  if (envHeaders !== undefined) {
    Object.assign(headers, parseOtlpHeaders(envHeaders));
  }
  const protocol =
    parseProtocol(env["OTEL_EXPORTER_OTLP_PROTOCOL"]) ?? file?.protocol ?? DEFAULT_PROTOCOL;
  const traceMinMs =
    parsePositiveNumber(env["COLLIE_TRACE_MIN_MS"]) ?? file?.traceMinMs ?? DEFAULT_TRACE_MIN_MS;
  const traceMaxPerSec =
    parsePositiveNumber(env["COLLIE_TRACE_MAX_PER_SEC"]) ??
    file?.traceMaxPerSec ??
    DEFAULT_TRACE_MAX_PER_SEC;
  const rawInterval =
    parsePositiveNumber(env["COLLIE_TELEMETRY_INTERVAL_MS"]) ??
    file?.exportIntervalMs ??
    DEFAULT_EXPORT_INTERVAL_MS;
  const exportIntervalMs = Math.max(1000, rawInterval);
  const logLevel = file?.logLevel ?? DEFAULT_LOG_LEVEL;
  const environment = file?.environment ?? DEFAULT_ENVIRONMENT;
  const resourceAttributes = file?.resourceAttributes ?? {};
  return {
    endpoint,
    headers,
    protocol,
    exportIntervalMs,
    traceMinMs,
    traceMaxPerSec,
    logLevel,
    environment,
    resourceAttributes,
  } satisfies ResolvedTelemetryConfig;
}

export const readTelemetryFile = Effect.fn("Tracing.readTelemetryFile")(function* (
  userDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const filePath = paths.join(userDir, TELEMETRY_FILE);
  if (!(yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false)))) {
    return null;
  }
  const text = yield* fs.readFileString(filePath).pipe(Effect.option);
  if (Option.isNone(text)) {
    return null;
  }
  const decoded = yield* Schema.decodeEffect(TelemetryFileJson)(text.value).pipe(
    Effect.tapError((cause) => Effect.logWarning(`ignoring invalid ${filePath}: ${String(cause)}`)),
    Effect.option,
  );
  return Option.getOrNull(decoded);
});

export interface AtLeastOptions {
  readonly maxPerSecond?: number;
}

const isErrorExit = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause);

// WARNING: a child never outlasts its parent, so every exported slow span's parent is exported too; failed spans are always exported regardless of duration.
export const atLeast = (inner: Tracer.Tracer, minMs: number, options?: AtLeastOptions) => {
  const minNs = BigInt(Math.max(0, Math.round(minMs * 1_000_000)));
  const maxPerSecond = options?.maxPerSecond ?? 0;
  let windowSec = -1n;
  let exportedInWindow = 0;

  return Tracer.make({
    context: inner.context,
    span: (spanOptions) => {
      const span = inner.span(spanOptions);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        if (!isErrorExit(exit)) {
          const tooShort =
            span.status._tag === "Started" && endTime - span.status.startTime < minNs;
          let rateLimited = false;
          if (!tooShort && maxPerSecond > 0) {
            const sec = endTime / 1_000_000_000n;
            if (sec !== windowSec) {
              windowSec = sec;
              exportedInWindow = 0;
            }
            if (exportedInWindow >= maxPerSecond) {
              rateLimited = true;
            } else if (span.sampled) {
              exportedInWindow += 1;
            }
          }
          if (tooShort || rateLimited) {
            // WARNING: the OTLP tracer's span keeps `sampled` as a plain field and reads it at its end to decide whether to export it.
            (span as { sampled: boolean }).sampled = false;
          }
        }
        end(endTime, exit);
      };
      return span;
    },
  });
};

const filterLogger = (inner: Logger.Logger<unknown, void>, minLevel: TelemetryLogLevel) =>
  Logger.make((options) => {
    if (LogLevel.isGreaterThanOrEqualTo(options.logLevel, minLevel)) {
      inner.log(options);
    }
  });

const readInstallationId = (stateDir: string | undefined) =>
  stateDir === undefined
    ? Effect.succeed<string | undefined>(undefined)
    : Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.readFileString(`${stateDir}/installation`).pipe(
          Effect.map((text) => {
            const trimmed = pipe(text, Str.trim);
            return trimmed === "" ? undefined : trimmed;
          }),
          Effect.orElseSucceed(() => undefined),
        ),
      );

const TELEMETRY_ENV_KEYS = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_PROTOCOL",
  "COLLIE_TRACE_MIN_MS",
  "COLLIE_TRACE_MAX_PER_SEC",
  "COLLIE_TELEMETRY_INTERVAL_MS",
] as const;

const readTelemetryEnv = Effect.gen(function* () {
  const out: Record<string, string | undefined> = {};
  for (const key of TELEMETRY_ENV_KEYS) {
    const value = yield* Config.option(Config.String(key)).pipe(
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isSome(value)) {
      out[key] = value.value;
    }
  }
  return out;
});

export const tracingLayer = (version: string, stateDir?: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const env = yield* currentEnv.pipe(Effect.option);
      const userDir = Option.isSome(env) ? env.value.userDir : undefined;
      const rawEnv = yield* readTelemetryEnv;
      const file = userDir === undefined ? null : yield* readTelemetryFile(userDir);
      const config = resolveTelemetryConfig(file, rawEnv);
      if (config === null) {
        return Layer.succeed(References.TracerEnabled)(false);
      }
      const installationId = yield* readInstallationId(stateDir);
      const baseAttributes = {
        ...config.resourceAttributes,
        "host.name": hostname(),
        "deployment.environment": config.environment,
      };
      const attributes =
        installationId === undefined
          ? baseAttributes
          : { ...baseAttributes, "service.instance.id": installationId };
      const resource = {
        serviceName: "collie-host",
        serviceVersion: version,
        attributes,
      };
      const exportInterval = Duration.millis(config.exportIntervalMs);
      const headers = Arr.isReadonlyArrayNonEmpty(Rec.keys(config.headers))
        ? config.headers
        : undefined;
      const common = {
        resource,
        headers,
        compression: "gzip" as const,
        exportInterval,
      };
      const tracer = Layer.effect(Tracer.Tracer)(
        Effect.map(
          OtlpTracer.make({
            ...common,
            url: `${config.endpoint}/v1/traces`,
          }),
          (inner) => atLeast(inner, config.traceMinMs, { maxPerSecond: config.traceMaxPerSec }),
        ),
      );
      const logger = Logger.layer(
        [
          Effect.map(
            OtlpLogger.make({
              ...common,
              url: `${config.endpoint}/v1/logs`,
            }),
            (inner) => filterLogger(inner, config.logLevel),
          ),
        ],
        { mergeWithExisting: true },
      );
      const metrics = OtlpMetrics.layer({
        ...common,
        url: `${config.endpoint}/v1/metrics`,
        temporality: "delta",
      });
      const serialization =
        config.protocol === "json" ? OtlpSerialization.layerJson : OtlpSerialization.layerProtobuf;
      const sampler = Layer.effectDiscard(
        startRuntimeMetricsSampler({ sampleIntervalMs: config.exportIntervalMs }),
      );
      // WARNING: the metrics layer provides the Flusher that tracer and logger register with.
      return Layer.mergeAll(tracer, logger, sampler).pipe(
        Layer.provideMerge(metrics),
        Layer.provide([serialization, FetchHttpClient.layer]),
      );
    }),
  ).pipe(Layer.orDie);
