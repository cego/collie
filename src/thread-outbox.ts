import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  Clock,
  Config,
  Context,
  Data,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Queue,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { outboxBackoffDelay, outboxTriggerStream } from "./syncers/thread-outbox";
import { epochMs, nowIso } from "./time";

export class OutboxRequestConflict extends Data.TaggedError("OutboxRequestConflict")<{
  readonly request: string;
  readonly reason: string;
}> {}

export const OutboxOperation = Schema.Literals(["ask", "reply", "escalate", "notify", "wake"]);
export type OutboxOperation = typeof OutboxOperation.Type;

export const OutboxStatus = Schema.Literals(["pending", "delivered", "failed"]);
export type OutboxStatus = typeof OutboxStatus.Type;

export const RouteKind = Schema.Literals(["task", "thread", "run", "project"]);
export type RouteKind = typeof RouteKind.Type;

export interface OutboxEntry {
  readonly seq: number;
  readonly request: string;
  readonly peerInstallation: string;
  readonly peerName: string;
  readonly operation: OutboxOperation;
  readonly thread: string | null;
  readonly task: string | null;
  readonly senderOrigin: string;
  readonly senderRun: string | null;
  readonly senderAgent: string | null;
  readonly payload: string;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EnqueueOutboxInput {
  readonly request: string;
  readonly peerInstallation: string;
  readonly peerName: string;
  readonly operation: OutboxOperation;
  readonly thread?: string | null;
  readonly autoThread?: boolean;
  readonly task?: string | null;
  readonly senderOrigin: string;
  readonly senderRun?: string | null;
  readonly senderAgent?: string | null;
  readonly payload: string;
}

export type OutboxSendOutcome =
  | { readonly _tag: "delivered" }
  | { readonly _tag: "transient"; readonly reason: string }
  | { readonly _tag: "permanent"; readonly reason: string };

export interface ThreadRoute {
  readonly peerInstallation: string;
  readonly peerName: string;
}

interface RawOutboxRow {
  readonly seq: number;
  readonly request: string;
  readonly peer_installation: string;
  readonly peer_name: string;
  readonly operation: string;
  readonly thread: string | null;
  readonly task: string | null;
  readonly sender_origin: string;
  readonly sender_run: string | null;
  readonly sender_agent: string | null;
  readonly payload: string;
  readonly status: string;
  readonly attempts: number;
  readonly next_attempt_at: string;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const decodeOperation = Schema.decodeUnknownOption(OutboxOperation);
const decodeStatus = Schema.decodeUnknownOption(OutboxStatus);

const toOutboxEntry = (row: RawOutboxRow) => {
  const entry: OutboxEntry = {
    seq: row.seq,
    request: row.request,
    peerInstallation: row.peer_installation,
    peerName: row.peer_name,
    operation: Option.getOrElse(decodeOperation(row.operation), () => "ask" as const),
    thread: row.thread,
    task: row.task,
    senderOrigin: row.sender_origin,
    senderRun: row.sender_run,
    senderAgent: row.sender_agent,
    payload: row.payload,
    status: Option.getOrElse(decodeStatus(row.status), () => "pending" as const),
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return entry;
};

export interface ThreadOutboxApi {
  readonly enqueue: (
    input: EnqueueOutboxInput,
  ) => Effect.Effect<OutboxEntry, OutboxRequestConflict>;
  readonly listPending: (peerInstallation?: string) => Effect.Effect<ReadonlyArray<OutboxEntry>>;
  readonly pendingCount: (peerInstallation?: string) => Effect.Effect<number>;
  readonly flushPeer: (peerInstallation: string) => Effect.Effect<number>;
  readonly flushDue: Effect.Effect<number>;
  readonly rememberRoute: (
    kind: RouteKind,
    targetId: string,
    peerInstallation: string,
    peerName: string,
  ) => Effect.Effect<void>;
  readonly routeOf: (kind: RouteKind, targetId: string) => Effect.Effect<ThreadRoute | null>;
}

export class ThreadOutbox extends Context.Service<ThreadOutbox, ThreadOutboxApi>()(
  "collie/ThreadOutbox",
) {}

const defaultBaseBackoff = Config.Duration("COLLIE_THREAD_OUTBOX_BASE_BACKOFF").pipe(
  Config.withDefault(Duration.millis(250)),
  Effect.orDie,
);

const defaultMaxBackoff = Config.Duration("COLLIE_THREAD_OUTBOX_MAX_BACKOFF").pipe(
  Config.withDefault(Duration.seconds(30)),
  Effect.orDie,
);

export interface ThreadOutboxOptions {
  readonly send: (entry: OutboxEntry) => Effect.Effect<OutboxSendOutcome>;
  readonly onPermanentFailure?: (entry: OutboxEntry, reason: string) => Effect.Effect<void>;
  readonly linked?: Queue.Dequeue<{ readonly installation: string; readonly name: string }>;
  readonly baseBackoff?: Duration.Duration;
  readonly maxBackoff?: Duration.Duration;
}

type OutboxTrigger =
  | { readonly _tag: "due" }
  | { readonly _tag: "peer"; readonly installation: string };

export const threadOutboxLayer = (options: ThreadOutboxOptions) =>
  Layer.effect(ThreadOutbox)(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const baseBackoff = options.baseBackoff ?? (yield* defaultBaseBackoff);
      const maxBackoff = options.maxBackoff ?? (yield* defaultMaxBackoff);
      const drainLock = yield* Semaphore.make(1);
      const triggers = yield* Queue.unbounded<OutboxTrigger>();

      const readByRequest = (request: string) =>
        sql<RawOutboxRow>`
          SELECT seq, request, peer_installation, peer_name, operation, thread, task,
                 sender_origin, sender_run, sender_agent, payload, status, attempts,
                 next_attempt_at, last_error, created_at, updated_at
          FROM collie_thread_outbox
          WHERE request = ${request}
          LIMIT 1
        `.pipe(
          Effect.map((rows) => (rows[0] === undefined ? null : toOutboxEntry(rows[0]))),
          Effect.orDie,
        );

      const enqueue = Effect.fn("ThreadOutbox.enqueue")(function* (input: EnqueueOutboxInput) {
        const now = yield* nowIso;
        const entry = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const existing = yield* readByRequest(input.request);
              if (existing !== null) {
                const normalizedPayload =
                  input.autoThread === true &&
                  input.thread !== undefined &&
                  input.thread !== null &&
                  existing.thread !== null
                    ? Str.replace(input.thread, existing.thread)(input.payload)
                    : input.payload;
                const sameThread =
                  input.autoThread === true || existing.thread === (input.thread ?? null);
                const matches =
                  existing.peerInstallation === input.peerInstallation &&
                  existing.operation === input.operation &&
                  sameThread &&
                  existing.task === (input.task ?? null) &&
                  existing.senderOrigin === input.senderOrigin &&
                  existing.senderRun === (input.senderRun ?? null) &&
                  existing.senderAgent === (input.senderAgent ?? null) &&
                  existing.payload === normalizedPayload;
                if (!matches) {
                  return yield* new OutboxRequestConflict({
                    request: input.request,
                    reason: `Request "${input.request}" was already queued with different arguments.`,
                  });
                }
                return existing;
              }
              yield* sql`
                INSERT INTO collie_thread_outbox (
                  request, peer_installation, peer_name, operation, thread, task,
                  sender_origin, sender_run, sender_agent, payload, status, attempts,
                  next_attempt_at, last_error, created_at, updated_at
                ) VALUES (
                  ${input.request}, ${input.peerInstallation}, ${input.peerName},
                  ${input.operation}, ${input.thread ?? null}, ${input.task ?? null},
                  ${input.senderOrigin}, ${input.senderRun ?? null}, ${input.senderAgent ?? null},
                  ${input.payload}, ${"pending"}, ${0}, ${now}, ${null}, ${now}, ${now}
                )
              `;
              const inserted = yield* readByRequest(input.request);
              return inserted!;
            }),
          )
          .pipe(Effect.catchTag("SqlError", Effect.die));
        yield* Queue.offer(triggers, { _tag: "due" });
        return entry;
      });

      const listPending = (peerInstallation?: string) =>
        Effect.gen(function* () {
          const rows =
            peerInstallation === undefined
              ? yield* sql<RawOutboxRow>`
                    SELECT seq, request, peer_installation, peer_name, operation, thread, task,
                           sender_origin, sender_run, sender_agent, payload, status, attempts,
                           next_attempt_at, last_error, created_at, updated_at
                    FROM collie_thread_outbox
                    WHERE status = 'pending'
                    ORDER BY next_attempt_at ASC, seq ASC
                  `
              : yield* sql<RawOutboxRow>`
                    SELECT seq, request, peer_installation, peer_name, operation, thread, task,
                           sender_origin, sender_run, sender_agent, payload, status, attempts,
                           next_attempt_at, last_error, created_at, updated_at
                    FROM collie_thread_outbox
                    WHERE status = 'pending' AND peer_installation = ${peerInstallation}
                    ORDER BY seq ASC
                  `;
          return Arr.map(rows, toOutboxEntry);
        }).pipe(Effect.orDie);

      const pendingCount = (peerInstallation?: string) =>
        Effect.gen(function* () {
          const rows =
            peerInstallation === undefined
              ? yield* sql<{ readonly n: number }>`
                    SELECT COUNT(*) AS n
                    FROM collie_thread_outbox
                    WHERE status = 'pending'
                  `
              : yield* sql<{ readonly n: number }>`
                    SELECT COUNT(*) AS n
                    FROM collie_thread_outbox
                    WHERE status = 'pending' AND peer_installation = ${peerInstallation}
                  `;
          return rows[0]?.n ?? 0;
        }).pipe(Effect.orDie);

      const markDelivered = (seq: number, now: string) =>
        sql`
          UPDATE collie_thread_outbox
          SET status = 'delivered',
              attempts = attempts + 1,
              last_error = NULL,
              updated_at = ${now}
          WHERE seq = ${seq}
        `.pipe(Effect.orDie);

      const markFailed = (seq: number, reasonText: string, now: string) =>
        sql`
          UPDATE collie_thread_outbox
          SET status = 'failed',
              attempts = attempts + 1,
              last_error = ${reasonText},
              updated_at = ${now}
          WHERE seq = ${seq}
        `.pipe(Effect.orDie);

      const deliverEntries = Effect.fn("ThreadOutbox.deliverEntries")(function* (
        entries: ReadonlyArray<OutboxEntry>,
      ) {
        let delivered = 0;
        const blockedPeers = new Set<string>();
        for (const entry of entries) {
          if (blockedPeers.has(entry.peerInstallation)) {
            continue;
          }
          const outcome = yield* options.send(entry);
          const nowMs = yield* Clock.currentTimeMillis;
          const now = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
          if (outcome._tag === "delivered") {
            yield* markDelivered(entry.seq, now);
            delivered += 1;
          } else if (outcome._tag === "permanent") {
            yield* markFailed(entry.seq, outcome.reason, now);
            if (options.onPermanentFailure !== undefined) {
              yield* options.onPermanentFailure(entry, outcome.reason).pipe(Effect.ignore);
            }
          } else {
            const nextAttempts = entry.attempts + 1;
            const delayMs = Duration.toMillis(
              yield* outboxBackoffDelay(nextAttempts, baseBackoff, maxBackoff),
            );
            const nextAttemptAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + delayMs));
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  yield* sql`
                    UPDATE collie_thread_outbox
                    SET attempts = ${nextAttempts},
                        next_attempt_at = ${nextAttemptAt},
                        last_error = ${outcome.reason},
                        updated_at = ${now}
                    WHERE seq = ${entry.seq}
                  `;
                  yield* sql`
                    UPDATE collie_thread_outbox
                    SET next_attempt_at = ${nextAttemptAt}
                    WHERE status = 'pending'
                      AND peer_installation = ${entry.peerInstallation}
                      AND next_attempt_at < ${nextAttemptAt}
                  `;
                }),
              )
              .pipe(Effect.orDie);
            blockedPeers.add(entry.peerInstallation);
          }
        }
        return delivered;
      });

      const flushPeer = Effect.fn("ThreadOutbox.flushPeer")(function* (peerInstallation: string) {
        return yield* drainLock.withPermits(1)(
          Effect.gen(function* () {
            const entries = yield* listPending(peerInstallation);
            if (entries.length === 0) {
              return 0;
            }
            return yield* deliverEntries(entries);
          }),
        );
      });

      const flushDue = drainLock.withPermits(1)(
        Effect.gen(function* () {
          const now = yield* nowIso;
          const rows = yield* sql<RawOutboxRow>`
            SELECT seq, request, peer_installation, peer_name, operation, thread, task,
                   sender_origin, sender_run, sender_agent, payload, status, attempts,
                   next_attempt_at, last_error, created_at, updated_at
            FROM collie_thread_outbox
            WHERE status = 'pending' AND next_attempt_at <= ${now}
            ORDER BY next_attempt_at ASC, seq ASC
          `.pipe(Effect.orDie);
          if (rows.length === 0) {
            return 0;
          }
          return yield* deliverEntries(Arr.map(rows, toOutboxEntry));
        }),
      );

      const nextWaitMs = Effect.gen(function* () {
        const rows = yield* sql<{ readonly next_attempt_at: string }>`
          SELECT next_attempt_at
          FROM collie_thread_outbox
          WHERE status = 'pending'
          ORDER BY next_attempt_at ASC, seq ASC
          LIMIT 1
        `.pipe(Effect.orDie);
        const first = rows[0];
        if (first === undefined) {
          return null;
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const targetMs = epochMs(first.next_attempt_at);
        if (!Number.isFinite(targetMs)) {
          return 1;
        }
        return Math.max(1, targetMs - nowMs);
      });

      const rememberRoute = Effect.fn("ThreadOutbox.rememberRoute")(function* (
        kind: RouteKind,
        targetId: string,
        peerInstallation: string,
        peerName: string,
      ) {
        const now = yield* nowIso;
        yield* sql`
          INSERT INTO collie_thread_routes (kind, target_id, peer_installation, peer_name, updated_at)
          VALUES (${kind}, ${targetId}, ${peerInstallation}, ${peerName}, ${now})
          ON CONFLICT(kind, target_id) DO UPDATE SET
            peer_installation = excluded.peer_installation,
            peer_name = excluded.peer_name,
            updated_at = excluded.updated_at
        `.pipe(Effect.orDie);
      });

      const routeOf = Effect.fn("ThreadOutbox.routeOf")(function* (
        kind: RouteKind,
        targetId: string,
      ) {
        const rows = yield* sql<{
          readonly peer_installation: string;
          readonly peer_name: string;
        }>`
          SELECT peer_installation, peer_name
          FROM collie_thread_routes
          WHERE kind = ${kind} AND target_id = ${targetId}
          LIMIT 1
        `.pipe(Effect.orDie);
        const row = rows[0];
        if (row === undefined) {
          return null;
        }
        const route: ThreadRoute = {
          peerInstallation: row.peer_installation,
          peerName: row.peer_name,
        };
        return route;
      });

      if (options.linked !== undefined) {
        const linked = options.linked;
        yield* Stream.fromQueue(linked).pipe(
          Stream.runForEach((peer) =>
            Queue.offer(triggers, { _tag: "peer", installation: peer.installation }).pipe(
              Effect.asVoid,
            ),
          ),
          Effect.forkScoped,
        );
      }

      yield* outboxTriggerStream(triggers, nextWaitMs).pipe(
        Stream.runForEach((trigger) =>
          trigger !== null && trigger._tag === "peer"
            ? flushPeer(trigger.installation).pipe(Effect.asVoid)
            : flushDue.pipe(Effect.asVoid),
        ),
        Effect.forkScoped,
      );

      const api: ThreadOutboxApi = {
        enqueue,
        listPending,
        pendingCount,
        flushPeer,
        flushDue,
        rememberRoute,
        routeOf,
      };
      return api;
    }),
  );
