import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  Config,
  Context,
  Deferred,
  Duration,
  Effect,
  Layer,
  Option,
  PubSub,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  DEFAULT_INLINE_WAIT_SECONDS,
  DEFAULT_THREADS_LIMIT,
  DeliveryState,
  MAX_INLINE_WAIT_SECONDS,
  THREAD_WAIT,
  ThreadConflict,
  ThreadInvalidInput,
  ThreadMessageKind,
  ThreadNotFound,
  ThreadStatus,
  ThreadTargetUnavailable,
  decodeThreadWait,
  encodeThreadWait,
} from "./collaboration-model";
import type {
  AskInput,
  AskResult,
  CollaborationError,
  ReplyInput,
  ReplyResult,
  ThreadActor,
  ThreadEvent,
  ThreadMessage,
  ThreadRecord,
  ThreadWithMessages,
  ThreadsInput,
  ThreadsResult,
} from "./collaboration-model";
import { RunRecords } from "./run-records";
import { nowIso } from "./time";

interface RawThreadRow {
  readonly id: string;
  readonly task: string | null;
  readonly project: string | null;
  readonly subject: string | null;
  readonly status: string;
  readonly delivery_state: string;
  readonly owner: string;
  readonly requester_origin: string;
  readonly requester_name: string;
  readonly requester_run: string | null;
  readonly requester_agent: string | null;
  readonly waiting_run: string | null;
  readonly waiting_agent: string | null;
  readonly turn_count: number;
  readonly hop_count: number;
  readonly last_seq: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RawMessageRow {
  readonly seq: number;
  readonly thread: string;
  readonly turn: number;
  readonly kind: string;
  readonly from_origin: string;
  readonly from_name: string;
  readonly from_run: string | null;
  readonly from_agent: string | null;
  readonly to_target: string;
  readonly body: string;
  readonly request: string | null;
  readonly decision: string | null;
  readonly spec_revision: number | null;
  readonly at: string;
}

const decodeStatus = Schema.decodeUnknownResult(ThreadStatus);
const decodeDeliveryState = Schema.decodeUnknownResult(DeliveryState);
const decodeMessageKind = Schema.decodeUnknownResult(ThreadMessageKind);

const defaultWaitDuration = Config.Duration("COLLIE_ASK_WAIT").pipe(
  Config.withDefault(Duration.seconds(DEFAULT_INLINE_WAIT_SECONDS)),
  Effect.orElseSucceed(() => Duration.seconds(DEFAULT_INLINE_WAIT_SECONDS)),
);

const toThreadRecord: (row: RawThreadRow) => ThreadRecord = (row) => ({
  id: row.id,
  task: row.task,
  project: row.project,
  subject: row.subject,
  status: Result.getOrElse(decodeStatus(row.status), () => "open" as const),
  deliveryState: Result.getOrElse(decodeDeliveryState(row.delivery_state), () => "queued" as const),
  owner: row.owner,
  requester: {
    origin: row.requester_origin,
    name: row.requester_name,
    run: row.requester_run,
    agent: row.requester_agent,
  },
  waitingRun: row.waiting_run,
  waitingAgent: row.waiting_agent,
  turnCount: row.turn_count,
  hopCount: row.hop_count,
  lastSeq: row.last_seq,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toThreadMessage: (row: RawMessageRow) => ThreadMessage = (row) => ({
  seq: row.seq,
  thread: row.thread,
  turn: row.turn,
  kind: Result.getOrElse(decodeMessageKind(row.kind), () => "ask" as const),
  from: {
    origin: row.from_origin,
    name: row.from_name,
    run: row.from_run,
    agent: row.from_agent,
  },
  to: row.to_target,
  body: row.body,
  request: row.request,
  decision: row.decision,
  specRevision: row.spec_revision,
  at: row.at,
});

const waiterKey = (threadId: string, turn: number) => `${threadId}:${turn}`;

const newThreadId = Effect.sync(() => {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return `thread-${Arr.join(
    Arr.map(Array.from(bytes), (b) => Str.padStart(2, "0")(b.toString(16))),
    "",
  )}`;
});

const inquiryPrompt = (thread: ThreadRecord, message: ThreadMessage) =>
  `[Collie Thread ${thread.id} · turn ${message.turn}${thread.subject === null ? "" : ` · ${thread.subject}`}] ${message.body} (Reply with collie_reply thread "${thread.id}")`;

const replyPrompt = (thread: ThreadRecord, message: ThreadMessage) =>
  `[Collie Thread ${thread.id} · reply turn ${message.turn}] ${message.body}`;

export interface ThreadDeliverer {
  readonly deliver: (opts: {
    readonly target: string;
    readonly text: string;
    readonly request: string;
    readonly actor: ThreadActor;
    readonly thread: string;
  }) => Effect.Effect<{
    readonly delivered: boolean;
    readonly resolvedTarget: string;
    readonly why?: string;
  }>;
}

export interface AskContext {
  readonly request: string;
  readonly actor: ThreadActor;
}

export interface ReplyContext {
  readonly request: string;
  readonly actor: ThreadActor;
}

export interface CollaborationApi {
  readonly ask: (input: AskInput, ctx: AskContext) => Effect.Effect<AskResult, CollaborationError>;
  readonly reply: (
    input: ReplyInput,
    ctx: ReplyContext,
  ) => Effect.Effect<ReplyResult, CollaborationError>;
  readonly threads: (input: ThreadsInput) => Effect.Effect<ThreadsResult, CollaborationError>;
  readonly events: Stream.Stream<ThreadEvent>;
}

export class Collaboration extends Context.Service<Collaboration, CollaborationApi>()(
  "collie/Collaboration",
) {}

export const waitingOnThreadOf = (runId: string, agent: string) =>
  Effect.gen(function* () {
    const rows = yield* RunRecords.use((records) => records.controlsOf(THREAD_WAIT, runId));
    for (const row of rows) {
      if (row.key === agent || row.key === "") {
        const decoded = decodeThreadWait(row.data);
        if (Option.isSome(decoded)) {
          return decoded.value;
        }
      }
    }
    return null;
  });

const clampWait = (configured: Duration.Duration, requested?: number) => {
  if (requested === undefined) {
    const ms = Math.min(Math.max(0, Duration.toMillis(configured)), MAX_INLINE_WAIT_SECONDS * 1000);
    return Duration.millis(ms);
  }
  const clamped = Math.min(Math.max(0, requested), MAX_INLINE_WAIT_SECONDS);
  return Duration.seconds(clamped);
};

export const collaborationLayer = (deliverer: ThreadDeliverer) =>
  Layer.effect(Collaboration)(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const runRecords = yield* RunRecords;
      const configuredWait = yield* defaultWaitDuration;
      const bus = yield* PubSub.unbounded<ThreadEvent>();
      const waiters = yield* Ref.make(new Map<string, Deferred.Deferred<ThreadMessage>>());

      const readThread = (id: string) =>
        sql<RawThreadRow>`
          SELECT id, task, project, subject, status, delivery_state, owner,
                 requester_origin, requester_name, requester_run, requester_agent,
                 waiting_run, waiting_agent, turn_count, hop_count, last_seq,
                 created_at, updated_at
          FROM collie_threads
          WHERE id = ${id}
          LIMIT 1
        `.pipe(
          Effect.map((rows) => (rows[0] === undefined ? null : toThreadRecord(rows[0]))),
          Effect.orDie,
        );

      const syncWaitControl = (runId: string | null, agent: string | null) =>
        runId === null
          ? Effect.void
          : Effect.gen(function* () {
              const key = agent ?? "";
              const open = yield* sql<{
                readonly id: string;
                readonly owner: string;
                readonly updated_at: string;
              }>`
                SELECT id, owner, updated_at
                FROM collie_threads
                WHERE waiting_run = ${runId} AND waiting_agent = ${agent}
                LIMIT 1
              `.pipe(Effect.orDie);
              const next = open[0];
              yield* runRecords.setControl(
                THREAD_WAIT,
                runId,
                next === undefined
                  ? null
                  : encodeThreadWait({
                      thread: next.id,
                      waitingOn: next.owner,
                      since: next.updated_at,
                    }),
                key,
              );
            });

      const nextSeq = sql<{ readonly next_seq: number }>`
        SELECT COALESCE(MAX(last_seq), 0) + 1 AS next_seq
        FROM collie_threads
      `.pipe(Effect.map((rows) => rows[0]?.next_seq ?? 1));

      const sameActor = (row: RawMessageRow, actor: ThreadActor) =>
        row.from_origin === actor.origin &&
        row.from_name === actor.name &&
        row.from_run === actor.run &&
        row.from_agent === actor.agent;

      const latestReplyFor = (threadId: string, turn: number) =>
        sql<RawMessageRow>`
          SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                 to_target, body, request, decision, spec_revision, at
          FROM collie_thread_messages
          WHERE thread = ${threadId}
            AND turn = ${turn}
            AND kind = 'reply'
          ORDER BY seq DESC
          LIMIT 1
        `.pipe(Effect.map((rows) => (rows[0] === undefined ? null : toThreadMessage(rows[0]))));

      const ask = Effect.fn("Collaboration.ask")(function* (input: AskInput, ctx: AskContext) {
        const to = Str.trim(input.to);
        const question = Str.trim(input.question);
        if (to === "") {
          return yield* new ThreadInvalidInput({ reason: "Target `to` must not be empty." });
        }
        if (question === "") {
          return yield* new ThreadInvalidInput({ reason: "`question` must not be empty." });
        }
        if (
          input.waitSeconds !== undefined &&
          (input.waitSeconds < 0 || input.waitSeconds > MAX_INLINE_WAIT_SECONDS)
        ) {
          return yield* new ThreadInvalidInput({
            reason: `waitSeconds must be between 0 and ${MAX_INLINE_WAIT_SECONDS}.`,
          });
        }
        const now = yield* nowIso;
        const createdId = input.thread === undefined ? yield* newThreadId : input.thread;
        const recorded = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (input.thread === undefined) {
                const priorOpen = yield* sql<RawMessageRow>`
                  SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                         to_target, body, request, decision, spec_revision, at
                  FROM collie_thread_messages
                  WHERE request = ${ctx.request}
                    AND kind = 'ask'
                    AND from_origin = ${ctx.actor.origin}
                    AND from_name = ${ctx.actor.name}
                    AND from_run IS ${ctx.actor.run}
                    AND from_agent IS ${ctx.actor.agent}
                  LIMIT 1
                `.pipe(Effect.orDie);
                if (priorOpen[0] !== undefined) {
                  const priorThread = yield* readThread(priorOpen[0].thread);
                  if (priorThread !== null) {
                    const requestedSubject =
                      input.subject !== undefined && Str.trim(input.subject) !== ""
                        ? Str.trim(input.subject)
                        : null;
                    const sameArgs =
                      priorOpen[0].to_target === to &&
                      priorOpen[0].body === question &&
                      priorThread.subject === requestedSubject &&
                      priorThread.task === (input.task ?? null) &&
                      priorThread.project === (input.project ?? null);
                    if (!sameArgs) {
                      return {
                        _tag: "conflict" as const,
                        id: priorThread.id,
                        reason: `Request ${ctx.request} was already used with different ask arguments.`,
                      };
                    }
                    return {
                      _tag: "ok" as const,
                      opened: false,
                      duplicate: true,
                      thread: priorThread,
                      message: toThreadMessage(priorOpen[0]),
                    };
                  }
                }
              }
              const existing = input.thread === undefined ? null : yield* readThread(input.thread);
              if (input.thread !== undefined && existing === null) {
                return { _tag: "not_found" as const, id: input.thread };
              }
              const prior = yield* sql<RawMessageRow>`
                SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                       to_target, body, request, decision, spec_revision, at
                FROM collie_thread_messages
                WHERE thread = ${createdId} AND request = ${ctx.request}
                LIMIT 1
              `.pipe(Effect.orDie);
              if (prior[0] !== undefined && existing !== null) {
                const sameArgs =
                  prior[0].kind === "ask" &&
                  sameActor(prior[0], ctx.actor) &&
                  prior[0].to_target === to &&
                  prior[0].body === question;
                if (!sameArgs) {
                  return {
                    _tag: "conflict" as const,
                    id: createdId,
                    reason: `Request ${ctx.request} was already used on thread ${createdId} with different arguments.`,
                  };
                }
                return {
                  _tag: "ok" as const,
                  opened: false,
                  duplicate: true,
                  thread: existing,
                  message: toThreadMessage(prior[0]),
                };
              }
              const nextTurn = (existing?.turnCount ?? 0) + 1;
              const subject =
                existing?.subject ??
                (input.subject !== undefined && Str.trim(input.subject) !== ""
                  ? Str.trim(input.subject)
                  : null);
              const task = existing?.task ?? input.task ?? null;
              const project = existing?.project ?? input.project ?? null;
              const seq = yield* nextSeq.pipe(Effect.orDie);
              const inserted = yield* sql<RawMessageRow>`
                INSERT INTO collie_thread_messages (
                  seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                  to_target, body, request, decision, spec_revision, at
                ) VALUES (
                  ${seq}, ${createdId}, ${nextTurn}, ${"ask"},
                  ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                  ${to}, ${question}, ${ctx.request}, ${null}, ${null}, ${now}
                )
                RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                          to_target, body, request, decision, spec_revision, at
              `.pipe(Effect.orDie);
              const msg = toThreadMessage(inserted[0]!);
              if (existing === null) {
                yield* sql`
                  INSERT INTO collie_threads (
                    id, task, project, subject, status, delivery_state, owner,
                    requester_origin, requester_name, requester_run, requester_agent,
                    waiting_run, waiting_agent, turn_count, hop_count, last_seq,
                    created_at, updated_at
                  ) VALUES (
                    ${createdId}, ${task}, ${project}, ${subject}, ${"open"}, ${"queued"}, ${to},
                    ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                    ${null}, ${null}, ${nextTurn}, ${0}, ${msg.seq}, ${now}, ${now}
                  )
                `.pipe(Effect.orDie);
              } else {
                yield* sql`
                  UPDATE collie_threads
                  SET status = ${"open"},
                      delivery_state = ${"queued"},
                      owner = ${to},
                      waiting_run = ${null},
                      waiting_agent = ${null},
                      turn_count = ${nextTurn},
                      last_seq = ${msg.seq},
                      updated_at = ${now}
                  WHERE id = ${createdId}
                `.pipe(Effect.orDie);
              }
              const updated = (yield* readThread(createdId))!;
              return {
                _tag: "ok" as const,
                opened: existing === null,
                duplicate: false,
                thread: updated,
                message: msg,
              };
            }),
          )
          .pipe(Effect.orDie);

        if (recorded._tag === "not_found") {
          return yield* new ThreadNotFound({ thread: recorded.id });
        }
        if (recorded._tag === "conflict") {
          return yield* new ThreadConflict({ thread: recorded.id, reason: recorded.reason });
        }

        if (recorded.duplicate) {
          const already = yield* latestReplyFor(recorded.thread.id, recorded.message.turn).pipe(
            Effect.orDie,
          );
          if (already !== null) {
            const res: AskResult = {
              status: "answered",
              thread: recorded.thread.id,
              seq: already.seq,
              turn: recorded.message.turn,
              reply: already,
            };
            return res;
          }
        }

        const key = waiterKey(recorded.thread.id, recorded.message.turn);
        const waiter = yield* Deferred.make<ThreadMessage>();
        yield* Ref.update(waiters, (map) => {
          const next = new Map(map);
          next.set(key, waiter);
          return next;
        });

        const cleanupWaiter = Ref.update(waiters, (map) => {
          const next = new Map(map);
          if (next.get(key) === waiter) {
            next.delete(key);
          }
          return next;
        });

        return yield* Effect.ensuring(
          Effect.gen(function* () {
            let resolvedTarget = recorded.thread.owner;
            if (!recorded.duplicate || recorded.thread.deliveryState === "failed") {
              const sent = yield* deliverer.deliver({
                target: to,
                text: inquiryPrompt(recorded.thread, recorded.message),
                request: `${ctx.request}:deliver`,
                actor: ctx.actor,
                thread: recorded.thread.id,
              });
              resolvedTarget = sent.resolvedTarget;
              const deliveredAt = yield* nowIso;
              if (!sent.delivered) {
                yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      const failedSeq = yield* nextSeq;
                      yield* sql`
                        UPDATE collie_threads
                        SET delivery_state = ${"failed"},
                            owner = ${resolvedTarget},
                            last_seq = ${failedSeq},
                            updated_at = ${deliveredAt}
                        WHERE id = ${recorded.thread.id}
                      `;
                    }),
                  )
                  .pipe(Effect.orDie);
                return yield* new ThreadTargetUnavailable({
                  target: to,
                  reason: `Target ${to} is not available for delivery.`,
                });
              }
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const deliveredSeq = yield* nextSeq;
                    yield* sql`
                      UPDATE collie_threads
                      SET delivery_state = CASE WHEN delivery_state IN ('queued', 'failed') THEN 'delivered' ELSE delivery_state END,
                          owner = ${resolvedTarget},
                          last_seq = ${deliveredSeq},
                          updated_at = ${deliveredAt}
                      WHERE id = ${recorded.thread.id}
                    `;
                  }),
                )
                .pipe(Effect.orDie);
              const afterDeliver = (yield* readThread(recorded.thread.id)) ?? recorded.thread;
              const event: ThreadEvent = recorded.opened
                ? { _tag: "Opened", thread: afterDeliver, message: recorded.message }
                : { _tag: "Message", thread: afterDeliver, message: recorded.message };
              yield* PubSub.publish(bus, event);
            }

            const waitDuration = clampWait(configuredWait, input.waitSeconds);
            const answered =
              Duration.toMillis(waitDuration) === 0
                ? yield* Deferred.poll(waiter).pipe(
                    Effect.flatMap(
                      Option.match({
                        onNone: () => Effect.succeed(Option.none<ThreadMessage>()),
                        onSome: (eff) => eff.pipe(Effect.asSome),
                      }),
                    ),
                  )
                : yield* Deferred.await(waiter).pipe(Effect.timeoutOption(waitDuration));

            if (Option.isSome(answered)) {
              const res: AskResult = {
                status: "answered",
                thread: recorded.thread.id,
                seq: answered.value.seq,
                turn: recorded.message.turn,
                reply: answered.value,
              };
              return res;
            }

            const waitingAt = yield* nowIso;
            const raced = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const latestReply = yield* latestReplyFor(
                    recorded.thread.id,
                    recorded.message.turn,
                  );
                  if (latestReply !== null) {
                    return latestReply;
                  }
                  const waitSeq = yield* nextSeq;
                  yield* sql`
                    UPDATE collie_threads
                    SET status = ${"waiting"},
                        waiting_run = ${ctx.actor.run},
                        waiting_agent = ${ctx.actor.agent},
                        last_seq = ${waitSeq},
                        updated_at = ${waitingAt}
                    WHERE id = ${recorded.thread.id}
                  `;
                  yield* cleanupWaiter;
                  return null;
                }),
              )
              .pipe(Effect.orDie);

            if (raced !== null) {
              const res: AskResult = {
                status: "answered",
                thread: recorded.thread.id,
                seq: raced.seq,
                turn: recorded.message.turn,
                reply: raced,
              };
              return res;
            }

            yield* syncWaitControl(ctx.actor.run, ctx.actor.agent);
            const res: AskResult = {
              status: "waiting",
              thread: recorded.thread.id,
              seq: recorded.message.seq,
              turn: recorded.message.turn,
              waitingOn: resolvedTarget,
            };
            return res;
          }),
          cleanupWaiter,
        );
      });

      const reply = Effect.fn("Collaboration.reply")(function* (
        input: ReplyInput,
        ctx: ReplyContext,
      ) {
        const threadId = Str.trim(input.thread);
        const answer = Str.trim(input.answer);
        if (threadId === "") {
          return yield* new ThreadInvalidInput({ reason: "`thread` must not be empty." });
        }
        if (answer === "") {
          return yield* new ThreadInvalidInput({ reason: "`answer` must not be empty." });
        }
        const now = yield* nowIso;
        const settled = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const existing = yield* readThread(threadId);
              if (existing === null) {
                return { _tag: "not_found" as const };
              }
              const prior = yield* sql<RawMessageRow>`
                SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                       to_target, body, request, decision, spec_revision, at
                FROM collie_thread_messages
                WHERE thread = ${threadId} AND request = ${ctx.request}
                LIMIT 1
              `;
              if (prior[0] !== undefined) {
                const sameArgs =
                  prior[0].kind === "reply" &&
                  sameActor(prior[0], ctx.actor) &&
                  prior[0].body === answer;
                if (!sameArgs) {
                  return {
                    _tag: "conflict" as const,
                    reason: `Request ${ctx.request} was already used on thread ${threadId} with different arguments.`,
                  };
                }
                return {
                  _tag: "ok" as const,
                  duplicate: true,
                  previousWaitingRun: existing.waitingRun,
                  previousWaitingAgent: existing.waitingAgent,
                  thread: existing,
                  message: toThreadMessage(prior[0]),
                };
              }
              if (existing.status !== "open" && existing.status !== "waiting") {
                return {
                  _tag: "conflict" as const,
                  reason: `Thread ${threadId} is ${existing.status} and has no open turn awaiting a reply.`,
                };
              }
              const target =
                existing.waitingRun !== null
                  ? `run:${existing.waitingRun}`
                  : existing.requester.run !== null
                    ? `run:${existing.requester.run}`
                    : existing.requester.name;
              const seq = yield* nextSeq;
              const inserted = yield* sql<RawMessageRow>`
                INSERT INTO collie_thread_messages (
                  seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                  to_target, body, request, decision, spec_revision, at
                ) VALUES (
                  ${seq}, ${threadId}, ${existing.turnCount}, ${"reply"},
                  ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                  ${target}, ${answer}, ${ctx.request}, ${null}, ${null}, ${now}
                )
                RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                          to_target, body, request, decision, spec_revision, at
              `;
              const msg = toThreadMessage(inserted[0]!);
              yield* sql`
                UPDATE collie_threads
                SET status = ${"answered"},
                    delivery_state = ${"answered"},
                    waiting_run = ${null},
                    waiting_agent = ${null},
                    last_seq = ${msg.seq},
                    updated_at = ${now}
                WHERE id = ${threadId}
              `;
              const updated = (yield* readThread(threadId))!;
              return {
                _tag: "ok" as const,
                duplicate: false,
                previousWaitingRun: existing.waitingRun,
                previousWaitingAgent: existing.waitingAgent,
                thread: updated,
                message: msg,
              };
            }),
          )
          .pipe(Effect.orDie);

        if (settled._tag === "not_found") {
          return yield* new ThreadNotFound({ thread: threadId });
        }
        if (settled._tag === "conflict") {
          return yield* new ThreadConflict({ thread: threadId, reason: settled.reason });
        }

        if (settled.previousWaitingRun !== null) {
          yield* syncWaitControl(settled.previousWaitingRun, settled.previousWaitingAgent);
        }

        const settledEvent: ThreadEvent = {
          _tag: "Settled",
          thread: settled.thread,
          message: settled.message,
        };
        yield* PubSub.publish(bus, settledEvent);

        const key = waiterKey(threadId, settled.message.turn);
        const inlineWaiter = (yield* Ref.get(waiters)).get(key);
        let woke = false;
        if (settled.previousWaitingRun === null && inlineWaiter !== undefined) {
          woke = yield* Deferred.succeed(inlineWaiter, settled.message);
        } else if (!settled.duplicate) {
          const wakeRun = settled.previousWaitingRun ?? settled.thread.requester.run;
          const wakeAgent = settled.previousWaitingAgent ?? settled.thread.requester.agent;
          if (wakeRun !== null) {
            const target = wakeAgent !== null ? `run:${wakeRun}:${wakeAgent}` : `run:${wakeRun}`;
            const sent = yield* deliverer.deliver({
              target,
              text: replyPrompt(settled.thread, settled.message),
              request: `${ctx.request}:wake:${target}`,
              actor: ctx.actor,
              thread: threadId,
            });
            woke = sent.delivered;
          }
        }

        const res: ReplyResult = {
          status: "answered",
          thread: threadId,
          seq: settled.message.seq,
          turn: settled.message.turn,
          woke,
        };
        return res;
      });

      const threads = Effect.fn("Collaboration.threads")(function* (input: ThreadsInput) {
        const limit = Math.min(Math.max(1, input.limit ?? DEFAULT_THREADS_LIMIT), 200);
        const lastSeq = input.lastSeq ?? 0;
        const statuses = input.status ?? [];

        const rawThreads = yield* Effect.gen(function* () {
          if (input.thread !== undefined) {
            return yield* sql<RawThreadRow>`
                SELECT id, task, project, subject, status, delivery_state, owner,
                       requester_origin, requester_name, requester_run, requester_agent,
                       waiting_run, waiting_agent, turn_count, hop_count, last_seq,
                       created_at, updated_at
                FROM collie_threads
                WHERE id = ${input.thread} AND last_seq > ${lastSeq}
                LIMIT 1
              `;
          }
          if (input.task !== undefined && statuses.length === 1) {
            return yield* sql<RawThreadRow>`
                SELECT id, task, project, subject, status, delivery_state, owner,
                       requester_origin, requester_name, requester_run, requester_agent,
                       waiting_run, waiting_agent, turn_count, hop_count, last_seq,
                       created_at, updated_at
                FROM collie_threads
                WHERE task = ${input.task} AND status = ${statuses[0]!} AND last_seq > ${lastSeq}
                ORDER BY last_seq ASC
                LIMIT ${limit}
              `;
          }
          if (input.project !== undefined && statuses.length === 1) {
            return yield* sql<RawThreadRow>`
                SELECT id, task, project, subject, status, delivery_state, owner,
                       requester_origin, requester_name, requester_run, requester_agent,
                       waiting_run, waiting_agent, turn_count, hop_count, last_seq,
                       created_at, updated_at
                FROM collie_threads
                WHERE project = ${input.project} AND status = ${statuses[0]!} AND last_seq > ${lastSeq}
                ORDER BY last_seq ASC
                LIMIT ${limit}
              `;
          }
          if (
            input.lastSeq !== undefined &&
            input.task === undefined &&
            input.project === undefined &&
            input.run === undefined &&
            statuses.length === 0
          ) {
            return yield* sql<RawThreadRow>`
                SELECT id, task, project, subject, status, delivery_state, owner,
                       requester_origin, requester_name, requester_run, requester_agent,
                       waiting_run, waiting_agent, turn_count, hop_count, last_seq,
                       created_at, updated_at
                FROM collie_threads
                WHERE last_seq > ${lastSeq}
                ORDER BY last_seq ASC, id ASC
                LIMIT ${limit}
              `;
          }
          if (
            statuses.length === 1 &&
            input.task === undefined &&
            input.project === undefined &&
            input.run === undefined
          ) {
            return yield* sql<RawThreadRow>`
                SELECT id, task, project, subject, status, delivery_state, owner,
                       requester_origin, requester_name, requester_run, requester_agent,
                       waiting_run, waiting_agent, turn_count, hop_count, last_seq,
                       created_at, updated_at
                FROM collie_threads
                WHERE status = ${statuses[0]!} AND last_seq > ${lastSeq}
                ORDER BY last_seq ASC, id ASC
                LIMIT ${limit}
              `;
          }
          const clauses = [sql`last_seq > ${lastSeq}`];
          if (input.task !== undefined) {
            clauses.push(sql`task = ${input.task}`);
          }
          if (input.project !== undefined) {
            clauses.push(sql`project = ${input.project}`);
          }
          if (input.run !== undefined) {
            const runTarget = `run:${input.run}`;
            clauses.push(
              sql`(requester_run = ${input.run} OR waiting_run = ${input.run} OR owner = ${runTarget})`,
            );
          }
          if (statuses.length > 0) {
            clauses.push(sql`status IN ${sql.in(statuses)}`);
          }
          return yield* sql<RawThreadRow>`
              SELECT id, task, project, subject, status, delivery_state, owner,
                     requester_origin, requester_name, requester_run, requester_agent,
                     waiting_run, waiting_agent, turn_count, hop_count, last_seq,
                     created_at, updated_at
              FROM collie_threads
              WHERE ${sql.and(clauses)}
              ORDER BY last_seq ASC, id ASC
              LIMIT ${limit}
            `;
        });

        const records = Arr.map(rawThreads, toThreadRecord);
        if (records.length === 0) {
          const empty: ThreadsResult = { threads: [], lastSeq };
          return empty;
        }

        const ids = Arr.map(records, (r) => r.id);
        const rawMessages = yield* sql<RawMessageRow>`
            SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                   to_target, body, request, decision, spec_revision, at
            FROM collie_thread_messages
            WHERE thread IN ${sql.in(ids)} AND seq > ${lastSeq}
            ORDER BY thread ASC, seq ASC
          `;

        const byThread = new Map<string, Array<ThreadMessage>>();
        let maxSeq = lastSeq;
        for (const row of rawMessages) {
          const msg = toThreadMessage(row);
          if (msg.seq > maxSeq) {
            maxSeq = msg.seq;
          }
          const list = byThread.get(msg.thread);
          if (list === undefined) {
            byThread.set(msg.thread, [msg]);
          } else {
            list.push(msg);
          }
        }
        for (const rec of records) {
          if (rec.lastSeq > maxSeq) {
            maxSeq = rec.lastSeq;
          }
        }

        const items: ReadonlyArray<ThreadWithMessages> = Arr.map(records, (thread) => ({
          thread,
          messages: byThread.get(thread.id) ?? [],
        }));
        const res: ThreadsResult = { threads: items, lastSeq: maxSeq };
        return res;
      }, Effect.orDie);

      const events = Stream.fromPubSub(bus);

      return Collaboration.of({ ask, reply, threads, events });
    }),
  );
