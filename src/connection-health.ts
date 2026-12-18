import * as Rec from "effect/Record";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Result,
  Schema,
  Semaphore,
  SubscriptionRef,
} from "effect";
import type { Stream } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { Toasted } from "./board-model";
import { CONNECTION_NAMES, ConnectionId } from "./connection-model";
import type { ConnectionAlert, ConnectionReading } from "./connection-model";
import { clearConnectionProbeCache, connectionsOnMachine } from "./connections";
import { DOCKER_LOGIN_FIX } from "./connection-probes";
import { loadDefaults } from "./config";
import type { PluginEnv } from "./env";
import type { Runner } from "./mr";
import { shell } from "./mr";
import { SOUND, wanted } from "./notify";
import { redact } from "./redact";
import type { SlackPeerLookup } from "./slack-credentials";
import { CONNECTION_REFRESH_EVERY, everyOnConnections } from "./syncers/connections";
import { nowIso } from "./time";

const HEALTH_FILE = "connection-health.json";

const ConnectionHealthEntry = Schema.Struct({
  seenOk: Schema.Boolean,
  state: Schema.Literals(["ok", "broken", "absent"]),
  since: Schema.NullOr(Schema.String),
  detail: Schema.String,
  fix: Schema.String,
  consecutiveTransient: Schema.Finite,
  runId: Schema.optionalKey(Schema.String),
  notifiedSince: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
type ConnectionHealthEntry = typeof ConnectionHealthEntry.Type;

const ConnectionHealthFile = Schema.Record(Schema.String, ConnectionHealthEntry);
const ConnectionHealthJson = Schema.fromJsonString(ConnectionHealthFile);
const decodeHealthFile = Schema.decodeUnknownResult(ConnectionHealthJson);
const encodeHealthFile = Schema.encodeResult(ConnectionHealthJson);

const AUTH_OR_CONFIG_RE =
  /\b401\b|\b403\b|token_expired|invalid_auth|account_inactive|token_revoked|missing_scope|not_authed|invalid_refresh_token|expired|unauthorized|unauthenticated|authentication|permission|scope|credential|not logged in|bad credentials|docker login|glab auth|gh auth|HELLE_API_TOKEN|LINEAR_API_KEY|SLACK_USER_TOKEN|valid .*JSON|could not be parsed|could not be read/i;

const TRANSIENT_RE =
  /did not answer within|timed?\s*out|timeout|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|socket hang up|network error|fetch failed|unable to connect|connection refused|connection reset|temporary failure|\b502\b|\b503\b|\b504\b|HTTP 5\d\d/i;

export const isTransientConnectionError = (detail: string) =>
  !AUTH_OR_CONFIG_RE.test(detail) && TRANSIENT_RE.test(detail);

const EMPTY_ENTRY: ConnectionHealthEntry = {
  seenOk: false,
  state: "absent",
  since: null,
  detail: "",
  fix: "",
  consecutiveTransient: 0,
  notifiedSince: null,
};

const alertFromEntry = (id: ConnectionId, entry: ConnectionHealthEntry) => {
  if (entry.since === null || entry.state === "ok") {
    return null;
  }
  const base: ConnectionAlert =
    entry.runId !== undefined
      ? {
          id,
          state: entry.state,
          detail: entry.detail,
          fix: entry.fix,
          since: entry.since,
          runId: entry.runId,
        }
      : {
          id,
          state: entry.state,
          detail: entry.detail,
          fix: entry.fix,
          since: entry.since,
        };
  return base;
};

const activeAlertsOf = (entries: ReadonlyMap<ConnectionId, ConnectionHealthEntry>) => {
  const out: Array<ConnectionAlert> = [];
  for (const id of ConnectionId.literals) {
    const entry = entries.get(id);
    if (entry === undefined) {
      continue;
    }
    const alert = alertFromEntry(id, entry);
    if (alert !== null) {
      out.push(alert);
    }
  }
  return out satisfies ReadonlyArray<ConnectionAlert>;
};

const makeEntry = (base: Omit<ConnectionHealthEntry, "runId">, runId: string | undefined) => {
  const entry: ConnectionHealthEntry = runId !== undefined ? { ...base, runId } : base;
  return entry;
};

const sameAlerts = (
  left: ReadonlyArray<ConnectionAlert>,
  right: ReadonlyArray<ConnectionAlert>,
) => {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.id !== b.id ||
      a.state !== b.state ||
      a.detail !== b.detail ||
      a.fix !== b.fix ||
      a.since !== b.since ||
      a.runId !== b.runId
    ) {
      return false;
    }
  }
  return true;
};

export interface ObserveOptions {
  readonly source?: "sweep" | "read" | "caller";
  readonly runId?: string;
}

export interface ReportFailureOptions {
  readonly runId?: string;
  readonly fix?: string;
}

export interface ConnectionHealthService {
  readonly alerts: Effect.Effect<ReadonlyArray<ConnectionAlert>>;
  readonly changes: Stream.Stream<ReadonlyArray<ConnectionAlert>>;
  readonly observe: (
    id: ConnectionId,
    reading: ConnectionReading,
    options?: ObserveOptions,
  ) => Effect.Effect<ReadonlyArray<ConnectionAlert>>;
  readonly reportFailure: (
    id: ConnectionId,
    reason: string,
    options?: ReportFailureOptions,
  ) => Effect.Effect<ReadonlyArray<ConnectionAlert>>;
  readonly clearIntentional: (id: ConnectionId) => Effect.Effect<ReadonlyArray<ConnectionAlert>>;
}

export class ConnectionHealth extends Context.Service<ConnectionHealth, ConnectionHealthService>()(
  "collie/ConnectionHealth",
) {}

export interface MakeConnectionHealthOptions {
  readonly stateDir: string;
  readonly userDir: string;
  readonly probe?: (id: ConnectionId) => Effect.Effect<ConnectionReading>;
  readonly onToast?: (toast: Toasted) => Effect.Effect<void>;
}

export const connectionAlertNewsKey = (alert: Pick<ConnectionAlert, "id" | "since">) =>
  `connection:${alert.id}:${alert.since}`;

export const connectionAlertNewsText = (alert: ConnectionAlert) => {
  const name = CONNECTION_NAMES[alert.id];
  const verb = alert.state === "absent" ? "is missing" : "is broken";
  return `${name} Connection ${verb}: ${alert.detail}. Fix: ${alert.fix}`;
};

let tmpSeq = 0;

export const makeConnectionHealth = (options: MakeConnectionHealthOptions) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(options.stateDir, HEALTH_FILE);
    const lock = yield* Semaphore.make(1);

    const entries = new Map<ConnectionId, ConnectionHealthEntry>();
    if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) {
      const raw = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
      const decoded = decodeHealthFile(raw);
      if (Result.isSuccess(decoded)) {
        for (const [id, entry] of Rec.toEntries(decoded.success)) {
          if (Schema.is(ConnectionId)(id) && entry !== undefined) {
            entries.set(id, entry);
          }
        }
      }
    }

    const alertsRef = yield* SubscriptionRef.make<ReadonlyArray<ConnectionAlert>>(
      activeAlertsOf(entries),
    );

    const persist = Effect.gen(function* () {
      const record: Record<string, ConnectionHealthEntry> = {};
      for (const [id, entry] of entries) {
        record[id] = entry;
      }
      const encoded = encodeHealthFile(record);
      if (Result.isFailure(encoded)) {
        return;
      }
      yield* fs.makeDirectory(options.stateDir, { recursive: true }).pipe(Effect.ignore);
      tmpSeq += 1;
      const tmp = `${file}.${process.pid}.${tmpSeq}.tmp`;
      yield* fs
        .writeFileString(tmp, `${encoded.success}\n`)
        .pipe(Effect.andThen(fs.rename(tmp, file)), Effect.ignore);
    });

    const publishIfChanged = Effect.gen(function* () {
      const next = activeAlertsOf(entries);
      const current = yield* SubscriptionRef.get(alertsRef);
      if (!sameAlerts(current, next)) {
        yield* SubscriptionRef.set(alertsRef, next);
      }
      return next;
    });

    const observeUnlocked = (
      id: ConnectionId,
      reading: ConnectionReading,
      observeOpts: ObserveOptions = {},
    ) =>
      Effect.gen(function* () {
        const source = observeOpts.source ?? "read";
        const prev = entries.get(id) ?? EMPTY_ENTRY;
        const now = yield* nowIso;

        let next: ConnectionHealthEntry;
        if (reading.state === "ok") {
          next = {
            seenOk: true,
            state: "ok",
            since: null,
            detail: "",
            fix: "",
            consecutiveTransient: 0,
            notifiedSince: null,
          };
        } else if (reading.state === "absent") {
          const detail = redact(reading.detail);
          const fix = redact(reading.fix);
          const shouldAlert = prev.seenOk || prev.since !== null || source === "caller";
          if (shouldAlert) {
            const since = prev.since ?? now;
            const runId = prev.since !== null ? prev.runId : observeOpts.runId;
            next = makeEntry(
              {
                seenOk: prev.seenOk,
                state: "absent",
                since,
                detail,
                fix,
                consecutiveTransient: 0,
                notifiedSince: prev.notifiedSince ?? null,
              },
              runId,
            );
          } else {
            next = {
              seenOk: false,
              state: "absent",
              since: null,
              detail,
              fix,
              consecutiveTransient: 0,
              notifiedSince: null,
            };
          }
        } else {
          const detail = redact(reading.detail);
          const fix = redact(reading.fix);
          const transient = source !== "caller" && isTransientConnectionError(detail);
          if (transient) {
            const consecutiveTransient = prev.consecutiveTransient + 1;
            if (prev.since !== null || consecutiveTransient >= 2) {
              const since = prev.since ?? now;
              const runId = prev.since !== null ? prev.runId : observeOpts.runId;
              next = makeEntry(
                {
                  seenOk: prev.seenOk,
                  state: "broken",
                  since,
                  detail,
                  fix,
                  consecutiveTransient,
                  notifiedSince: prev.notifiedSince ?? null,
                },
                runId,
              );
            } else {
              next = {
                seenOk: prev.seenOk,
                state: "broken",
                since: null,
                detail,
                fix,
                consecutiveTransient,
                notifiedSince: prev.notifiedSince ?? null,
              };
            }
          } else {
            const since = prev.since ?? now;
            const runId = prev.since !== null ? prev.runId : observeOpts.runId;
            next = makeEntry(
              {
                seenOk: prev.seenOk,
                state: "broken",
                since,
                detail,
                fix,
                consecutiveTransient: 0,
                notifiedSince: prev.notifiedSince ?? null,
              },
              runId,
            );
          }
        }

        const shouldToast = next.since !== null && next.notifiedSince !== next.since;
        if (shouldToast) {
          next = { ...next, notifiedSince: next.since };
        }

        entries.set(id, next);
        yield* persist;
        const published = yield* publishIfChanged;

        if (shouldToast && options.onToast !== undefined && next.state !== "ok") {
          const settings = yield* loadDefaults(options.userDir).pipe(
            Effect.map((defaults) => defaults.notifications),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.orElseSucceed(() => ({})),
          );
          if (wanted(settings, "connection-broken")) {
            yield* options
              .onToast({
                runId: next.runId ?? "",
                title: `${CONNECTION_NAMES[id]} Connection ${next.state === "absent" ? "missing" : "broken"}`,
                body: `${next.detail}\nFix: ${next.fix}`,
                sound: SOUND["connection-broken"],
              })
              .pipe(Effect.ignore);
          }
        }
        return published;
      });

    const service: ConnectionHealthService = {
      alerts: SubscriptionRef.get(alertsRef),
      changes: SubscriptionRef.changes(alertsRef),
      observe: (id, reading, observeOpts) =>
        lock.withPermits(1)(observeUnlocked(id, reading, observeOpts)),
      reportFailure: (id, reason, reportOpts = {}) =>
        Effect.gen(function* () {
          clearConnectionProbeCache();
          const fallback: ConnectionReading = {
            state: "broken",
            detail: redact(reason),
            fix: redact(reportOpts.fix ?? ""),
          };
          const reading =
            options.probe === undefined
              ? fallback
              : yield* options.probe(id).pipe(
                  Effect.map((probed) => {
                    if (probed.state === "ok") {
                      return isTransientConnectionError(reason) ? probed : fallback;
                    }
                    if (
                      reportOpts.fix !== undefined &&
                      reportOpts.fix !== "" &&
                      (probed.fix === "" || probed.fix === DOCKER_LOGIN_FIX)
                    ) {
                      return {
                        state: probed.state,
                        detail: redact(reason),
                        fix: redact(reportOpts.fix),
                      } satisfies ConnectionReading;
                    }
                    return probed;
                  }),
                  Effect.catchCause(() => Effect.succeed(fallback)),
                );
          return yield* lock.withPermits(1)(
            observeUnlocked(
              id,
              reading,
              reading.state === "ok"
                ? { source: "read" }
                : { source: "caller", runId: reportOpts.runId },
            ),
          );
        }),
      clearIntentional: (id) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            entries.set(id, EMPTY_ENTRY);
            yield* persist;
            return yield* publishIfChanged;
          }),
        ),
    };

    return service;
  });

export const connectionHealthLayer = (options: MakeConnectionHealthOptions) =>
  Layer.effect(ConnectionHealth, makeConnectionHealth(options));

export interface ConnectionMonitorOptions {
  readonly run?: Runner<ChildProcessSpawner.ChildProcessSpawner>;
  readonly slackPeers?: SlackPeerLookup;
  readonly probeAll?: Effect.Effect<
    ReadonlyArray<{ readonly id: ConnectionId; readonly reading: ConnectionReading }>
  >;
}

export const connectionHealthSweep = (
  env: PluginEnv,
  health: ConnectionHealthService,
  options: ConnectionMonitorOptions = {},
) =>
  Effect.gen(function* () {
    clearConnectionProbeCache();
    const readings =
      options.probeAll !== undefined
        ? yield* options.probeAll
        : yield* connectionsOnMachine(env, options.run ?? shell, options.slackPeers);
    for (const { id, reading } of readings) {
      yield* health.observe(id, reading, { source: "sweep" });
    }
  });

export const connectionHealthMonitor = (
  env: PluginEnv,
  health: ConnectionHealthService,
  options: ConnectionMonitorOptions = {},
) => everyOnConnections(CONNECTION_REFRESH_EVERY, connectionHealthSweep(env, health, options));
