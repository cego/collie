import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  Config,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  PubSub,
  Queue,
  Ref,
  Result,
  Schema,
  Scope,
  Semaphore,
  Stream,
  SynchronizedRef,
  flow,
} from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import {
  AuthorityRung,
  DEFAULT_INLINE_WAIT_SECONDS,
  DEFAULT_TASK_ROOM_LIMIT,
  DEFAULT_THREADS_LIMIT,
  DelegationConcurrencyLimit,
  DeliveryState,
  MAX_CONCURRENT_DELEGATIONS,
  MAX_DELEGATION_DEPTH,
  MAX_INLINE_WAIT_SECONDS,
  MAX_THREAD_HOPS,
  MAX_THREAD_TURNS,
  THREAD_WAIT,
  THREADS,
  ThreadConflict,
  ThreadCrossProject,
  ThreadGrantLocked,
  ThreadInvalidInput,
  ThreadMessageKind,
  ThreadNotFound,
  ThreadStatus,
  ThreadTargetUnavailable,
  decodeThreadWait,
  encodeThreadWait,
  nextRungUp,
  rungRank,
  summarizeSpecDiff,
  waitingLabel,
} from "./collaboration-model";
import type {
  QueuedInquiry,
  AskInput,
  AskResult,
  CollaborationError,
  DelegateInput,
  DelegateResult,
  DelegationMode,
  EscalateInput,
  EscalateResult,
  EscalateTarget,
  NotifyInput,
  NotifyResult,
  ReplyInput,
  ReplyResult,
  SpecDiffSummary,
  TaskRoomEntry,
  TaskRoomInput,
  TaskRoomResult,
  ThreadActor,
  ThreadEvent,
  ThreadMessage,
  ThreadRecord,
  ThreadTargetSettled,
  ThreadWithMessages,
  ThreadsInput,
  ThreadsResult,
} from "./collaboration-model";
import { sha256Hex } from "./attachments";
import { STOP } from "./controls";
import { isLocked } from "./project";
import { RunRecords } from "./run-records";
import { TaskWrites } from "./store-writes";
import { TASKS } from "./task";
import { TASK_CONTEXT, TaskPostSchema, TaskSpecSchema } from "./task-context";
import type { TaskPost, TaskSpec } from "./task-context";
import type { TaskChatInboxApi } from "./task-chat-inbox";
import { compareSpecs, ticketsInSpec } from "./task-spec";
import type { SpecComparison, SpecRevision, SpecTicket } from "./task-spec";
import { nowIso } from "./time";

interface RawThreadRow {
  readonly id: string;
  readonly task: string | null;
  readonly project: string | null;
  readonly subject: string | null;
  readonly status: string;
  readonly delivery_state: string;
  readonly owner: string;
  readonly owner_rung: string;
  readonly owner_agent: string | null;
  readonly reminded_turn: number;
  readonly decision: string | null;
  readonly grant_kind: string | null;
  readonly requester_origin: string;
  readonly requester_name: string;
  readonly requester_run: string | null;
  readonly requester_agent: string | null;
  readonly requester_machine: string | null;
  readonly waiting_run: string | null;
  readonly waiting_agent: string | null;
  readonly waiting_machine: string | null;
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
const decodeAuthorityRung = Schema.decodeUnknownResult(AuthorityRung);
const TaskPostJson = Schema.fromJsonString(TaskPostSchema);
const encodeTaskPost = flow(Schema.encodeResult(TaskPostJson), Result.getOrThrow);
const decodeTaskPost = Schema.decodeOption(TaskPostJson);
const TaskSpecJson = Schema.fromJsonString(TaskSpecSchema);
const encodeTaskSpec = flow(Schema.encodeResult(TaskSpecJson), Result.getOrThrow);
const decodeTaskSpec = Schema.decodeOption(TaskSpecJson);

const specDigestOf = (text: string, tickets: ReadonlyArray<SpecTicket>) =>
  sha256Hex(Arr.join([text, ...Arr.map(tickets, (ticket) => `${ticket.id}:${ticket.text}`)], "\n"));

const emptySpecRevision = (task: string) => {
  const returned: SpecRevision = {
    task,
    revision: 0,
    at: "",
    actor: "",
    rationale: null,
    text: "",
    tickets: [],
  };
  return returned;
};

const defaultWaitDuration = Config.Duration("COLLIE_ASK_WAIT").pipe(
  Config.withDefault(Duration.seconds(DEFAULT_INLINE_WAIT_SECONDS)),
  Effect.orElseSucceed(() => Duration.seconds(DEFAULT_INLINE_WAIT_SECONDS)),
);

const inferRung = (target: string) => {
  const rung: AuthorityRung =
    target === "human"
      ? "human"
      : target === "pm" || Str.startsWith("pm:")(target)
        ? "pm"
        : target === "task" || Str.startsWith("task:")(target)
          ? "task"
          : "peer";
  return rung;
};

const toThreadRecord: (row: RawThreadRow) => ThreadRecord = (row) => ({
  id: row.id,
  task: row.task,
  project: row.project,
  subject: row.subject,
  status: Result.getOrElse(decodeStatus(row.status), () => "open" as const),
  deliveryState: Result.getOrElse(decodeDeliveryState(row.delivery_state), () => "queued" as const),
  owner: row.owner,
  ownerRung: Result.getOrElse(decodeAuthorityRung(row.owner_rung), () => inferRung(row.owner)),
  ownerAgent: row.owner_agent,
  remindedTurn: row.reminded_turn,
  decision: row.decision,
  grant: row.grant_kind,
  requester: {
    origin: row.requester_origin,
    name: row.requester_name,
    run: row.requester_run,
    agent: row.requester_agent,
    ...(row.requester_machine !== null && { machine: row.requester_machine }),
  },
  waitingRun: row.waiting_run,
  waitingAgent: row.waiting_agent,
  ...(row.waiting_machine !== null && { waitingMachine: row.waiting_machine }),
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

const newDecisionPostId = Effect.sync(() => {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return `post-${Arr.join(
    Arr.map(Array.from(bytes), (b) => Str.padStart(2, "0")(b.toString(16))),
    "",
  )}`;
});

const inquiryPrompt = (thread: ThreadRecord, message: ThreadMessage) =>
  `[Collie Thread ${thread.id} · turn ${message.turn}${thread.subject === null ? "" : ` · ${thread.subject}`}] ${message.body} (Reply with collie_reply thread "${thread.id}" or escalate with collie_escalate)`;

const replyPrompt = (thread: ThreadRecord, message: ThreadMessage) =>
  `[Collie Thread ${thread.id} · reply turn ${message.turn}] ${message.body}`;

const humanAnsweredPrompt = (thread: ThreadRecord, message: ThreadMessage) =>
  `[Collie Thread ${thread.id} · answered] The human answered turn ${message.turn}, so it no longer needs your reply: ${message.body}`;

const reminderPrompt = (thread: ThreadRecord) =>
  `[Collie Thread ${thread.id} · reminder] You went idle while owning unanswered Thread ${thread.id} (turn ${thread.turnCount}). Answer with collie_reply thread "${thread.id}" or escalate with collie_escalate.`;

const timeoutPrompt = (thread: ThreadRecord) =>
  `[Collie Thread ${thread.id} · timed_out] ${thread.owner} went idle twice without answering turn ${thread.turnCount}.`;

const threadContextPrompt = (
  thread: ThreadRecord,
  messages: ReadonlyArray<ThreadMessage>,
  reason: string,
  extraQuestion?: string,
) => {
  const header = `[Collie Thread ${thread.id}${thread.subject === null ? "" : ` · ${thread.subject}`}] Escalated: ${reason}`;
  const history = Arr.map(
    messages,
    (msg) =>
      `#${msg.seq} [turn ${msg.turn} ${msg.kind}] ${msg.from.name} -> ${msg.to}: ${msg.body}`,
  );
  const tail = extraQuestion === undefined ? [] : [`Pending follow-up question: ${extraQuestion}`];
  return Arr.join([header, ...history, ...tail], "\n");
};

const HOST_ACTOR: ThreadActor = {
  origin: "host",
  name: "collie",
  run: null,
  agent: null,
};

type InlineResolution =
  | { readonly _tag: "replied"; readonly message: ThreadMessage }
  | {
      readonly _tag: "escalated";
      readonly waitingOn: string;
      readonly decision: string | null;
    }
  | { readonly _tag: "timed_out" };

const agentTarget = (owner: string, agent: string | null) =>
  Str.startsWith("run:")(owner) && agent !== null && !Str.includes(":")(Str.slice(4)(owner))
    ? `${owner}:${agent}`
    : owner;

const isHumanReplyOrigin = (origin: string) =>
  origin === "cli-tty" || origin === "board" || origin === "desktop";

export interface DeliveryOutcome {
  readonly delivered: boolean;
  readonly resolvedTarget: string;
  readonly ownerRung?: AuthorityRung;
  readonly ownerAgent?: string | null;
  readonly decision?: string | null;
  readonly why?: string;
  readonly held?: boolean;
}

export interface ThreadDeliverer {
  readonly deliver: (opts: {
    readonly target: string;
    readonly text: string;
    readonly request: string;
    readonly actor: ThreadActor;
    readonly thread: string;
    readonly turn?: number;
    readonly hopCount?: number;
    readonly task?: string | null;
    readonly project?: string | null;
    readonly grant?: string | null;
    readonly requesterRun?: string | null;
    readonly requesterAgent?: string | null;
    readonly requesterMachine?: string | null;
    readonly isReminder?: boolean;
    readonly allowFallback?: boolean;
    readonly warmOnly?: boolean;
  }) => Effect.Effect<
    DeliveryOutcome,
    ThreadCrossProject | ThreadTargetSettled | ThreadTargetUnavailable
  >;
}

export interface AskContext {
  readonly request: string;
  readonly actor: ThreadActor;
  readonly preferredThread?: string;
}

export interface ReplyContext {
  readonly request: string;
  readonly actor: ThreadActor;
  readonly expectedTurn?: number | null;
  readonly expectedDecision?: string | null;
}

export interface EscalateContext {
  readonly request: string;
  readonly actor: ThreadActor;
}

export interface NotifyContext {
  readonly request: string;
  readonly actor: ThreadActor;
  readonly preferredThread?: string;
}

export interface DelegateContext {
  readonly request: string;
  readonly actor: ThreadActor;
}

export interface SpawnHelperInput {
  readonly request: string;
  readonly goal: string;
  readonly mode: DelegationMode;
  readonly model?: string;
  readonly thread: string;
  readonly task: string;
  readonly project: string;
  readonly parentRunId: string | null;
  readonly actor: ThreadActor;
  readonly depth: number;
}

export interface SpawnedHelper {
  readonly runId: string;
  readonly worktreePath: string | null;
  readonly teardown: Effect.Effect<void>;
}

export interface RecoveredDelegation {
  readonly runId: string;
  readonly parentRunId: string | null;
  readonly task: string;
  readonly project: string;
  readonly thread: string;
  readonly mode: DelegationMode;
  readonly depth: number;
  readonly requester: ThreadActor;
  readonly worktreePath: string | null;
  readonly teardown: Effect.Effect<void>;
}

export interface DelegationHooks {
  readonly spawnHelper: (
    input: SpawnHelperInput,
  ) => Effect.Effect<SpawnedHelper, CollaborationError>;
  readonly closeHelper: (runId: string, reason: string) => Effect.Effect<void>;
  readonly parentChainDepth?: (runId: string) => Effect.Effect<number>;
  readonly recoverActive?: Effect.Effect<ReadonlyArray<RecoveredDelegation>>;
}

export interface CollaborationApi {
  readonly ask: (input: AskInput, ctx: AskContext) => Effect.Effect<AskResult, CollaborationError>;
  readonly reply: (
    input: ReplyInput,
    ctx: ReplyContext,
  ) => Effect.Effect<ReplyResult, CollaborationError>;
  readonly escalate: (
    input: EscalateInput,
    ctx: EscalateContext,
  ) => Effect.Effect<EscalateResult, CollaborationError>;
  readonly notify: (
    input: NotifyInput,
    ctx: NotifyContext,
  ) => Effect.Effect<NotifyResult, CollaborationError>;
  readonly delegate: (
    input: DelegateInput,
    ctx: DelegateContext,
  ) => Effect.Effect<DelegateResult, CollaborationError>;
  readonly onRunSettled: (runId: string, summary?: string | null) => Effect.Effect<void>;
  readonly activeDelegationRuns: Effect.Effect<
    ReadonlyArray<{ readonly runId: string; readonly parentRunId: string | null }>
  >;
  readonly flushNotifications: Effect.Effect<void>;
  readonly threads: (input: ThreadsInput) => Effect.Effect<ThreadsResult, CollaborationError>;
  readonly taskRoom: (input: TaskRoomInput) => Effect.Effect<TaskRoomResult, CollaborationError>;
  readonly taskRoomFeed: (
    input: TaskRoomInput,
  ) => Stream.Stream<TaskRoomResult, CollaborationError>;
  readonly taskChatFocus: (task: string) => Stream.Stream<boolean>;
  readonly taskChatFlush: (task: string) => Effect.Effect<ReadonlyArray<QueuedInquiry>>;
  readonly onAgentIdle: (agent: string) => Effect.Effect<void>;
  readonly events: Stream.Stream<ThreadEvent>;
}

export class Collaboration extends Context.Service<Collaboration, CollaborationApi>()(
  "collie/Collaboration",
) {}

export const helperChainDepth = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly helper_depth: number }>`
      WITH RECURSIVE chain(run, workflow, parent, depth) AS (
        SELECT run, workflow, parent, 0
        FROM collie_runs
        WHERE run = ${runId}
        UNION ALL
        SELECT r.run, r.workflow, r.parent, c.depth + 1
        FROM collie_runs r
        JOIN chain c ON r.run = c.parent
        WHERE c.depth < 16
      )
      SELECT COUNT(*) AS helper_depth
      FROM chain
      WHERE workflow = ${"helper"}
    `.pipe(Effect.orDie);
    return rows[0]?.helper_depth ?? 0;
  });

export const stoppedRunIds = (runIds: ReadonlyArray<string>) =>
  runIds.length === 0
    ? Effect.succeed(new Set<string>())
    : Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly run: string }>`
          SELECT run
          FROM collie_controls
          WHERE control = ${STOP}
            AND ${sql.in("run", runIds)}
            AND key = ${""}
        `.pipe(Effect.orDie);
        return new Set(Arr.map(rows, (row) => row.run));
      });

export const threadWaits = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly task: string;
    readonly owner: string;
    readonly owner_rung: AuthorityRung;
  }>`
    SELECT task, owner, owner_rung
    FROM collie_threads
    WHERE status IN ('open', 'waiting', 'escalated') AND task IS NOT NULL
  `.pipe(Effect.orDie);
  const humanOwned = new Set(
    Arr.filterMap(rows, (row) =>
      row.owner_rung === "human" ? Result.succeed(row.task) : Result.failVoid,
    ),
  );
  const highest = new Map<string, { readonly rung: AuthorityRung; readonly owner: string }>();
  for (const row of rows) {
    const had = highest.get(row.task);
    if (
      !humanOwned.has(row.task) &&
      (had === undefined || rungRank(row.owner_rung) > rungRank(had.rung))
    ) {
      highest.set(row.task, { rung: row.owner_rung, owner: row.owner });
    }
  }
  const waits: ReadonlyMap<string, string> = new Map(
    Arr.map([...highest], ([task, one]) => [task, waitingLabel(one.rung, one.owner)] as const),
  );
  return waits;
});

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

export interface CollaborationHooks {
  readonly inbox?: TaskChatInboxApi;
  readonly delegation?: DelegationHooks;
  readonly syncTaskSpec?: (
    task: string,
    spec: TaskSpec,
    comparison: SpecComparison,
  ) => Effect.Effect<void>;
}

interface ActiveDelegation {
  readonly runId: string;
  readonly parentRunId: string | null;
  readonly task: string;
  readonly project: string;
  readonly thread: string;
  readonly delegationTurn: number;
  readonly mode: DelegationMode;
  readonly depth: number;
  readonly requester: ThreadActor;
  readonly worktreePath: string | null;
  readonly scope: Scope.Closeable;
}

export const collaborationLayer = (deliverer: ThreadDeliverer, hooks?: CollaborationHooks) =>
  Layer.effect(Collaboration)(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const runRecords = yield* RunRecords;
      const inbox = hooks?.inbox;
      const reactivity = Option.getOrUndefined(yield* Effect.serviceOption(Reactivity.Reactivity));
      const taskWrites = Option.getOrUndefined(yield* Effect.serviceOption(TaskWrites));
      const notifyTaskChanged = (task: string) =>
        Effect.andThen(
          Effect.sync(() => taskWrites?.([task])),
          reactivity === undefined ? Effect.void : reactivity.invalidate([TASK_CONTEXT, TASKS]),
        );

      const recordTaskRoomEvent = (
        task: string | null,
        kind: "thread_message" | "decision" | "spec_revision" | "run_milestone",
        refId: string,
        refSeq: number,
        at: string,
      ) =>
        task === null
          ? Effect.void
          : sql`
              INSERT INTO collie_task_room_events (task, kind, ref_id, ref_seq, at)
              VALUES (${task}, ${kind}, ${refId}, ${refSeq}, ${at})
            `.pipe(Effect.asVoid);
      const configuredWait = yield* defaultWaitDuration;
      const bus = yield* PubSub.unbounded<ThreadEvent>();
      const published = (event: ThreadEvent) =>
        Effect.andThen(
          PubSub.publish(bus, event),
          reactivity === undefined ? Effect.void : reactivity.invalidate([THREADS]),
        );
      const waiters = yield* Ref.make(new Map<string, Deferred.Deferred<InlineResolution>>());
      const threadLocks = yield* SynchronizedRef.make(new Map<string, Semaphore.Semaphore>());
      const activeDelegations = yield* SynchronizedRef.make<ReadonlyMap<string, ActiveDelegation>>(
        new Map(),
      );
      const taskLocks = yield* SynchronizedRef.make(new Map<string, Semaphore.Semaphore>());

      const withTaskLock = <A, E, R>(taskKey: string, effect: Effect.Effect<A, E, R>) =>
        Effect.flatMap(
          SynchronizedRef.modifyEffect(taskLocks, (map) => {
            const existing = map.get(taskKey);
            if (existing !== undefined) {
              return Effect.succeed([existing, map] as const);
            }
            return Effect.map(Semaphore.make(1), (sem) => {
              const next = new Map(map);
              next.set(taskKey, sem);
              return [sem, next] as const;
            });
          }),
          (sem) => sem.withPermits(1)(effect),
        );

      const closeDelegation = (runId: string) =>
        Effect.gen(function* () {
          const removed = yield* SynchronizedRef.modify(activeDelegations, (map) => {
            const toRemove = new Set<string>();
            if (map.has(runId)) {
              toRemove.add(runId);
            }
            const frontier = [runId];
            while (frontier.length > 0) {
              const parentId = frontier.pop()!;
              for (const entry of map.values()) {
                if (entry.parentRunId === parentId && !toRemove.has(entry.runId)) {
                  toRemove.add(entry.runId);
                  frontier.push(entry.runId);
                }
              }
            }
            if (toRemove.size === 0) {
              const empty: ReadonlyArray<ActiveDelegation> = [];
              return [empty, map] as const;
            }
            const next = new Map(map);
            const entries: Array<ActiveDelegation> = [];
            for (const id of toRemove) {
              const found = next.get(id);
              if (found !== undefined) {
                entries.push(found);
                next.delete(id);
              }
            }
            return [entries, next] as const;
          });
          yield* Effect.forEach(
            removed,
            (entry) => Scope.close(entry.scope, Exit.void).pipe(Effect.ignore),
            { discard: true },
          );
        });

      if (hooks?.delegation?.recoverActive !== undefined) {
        const recovered = yield* hooks.delegation.recoverActive;
        if (recovered.length > 0) {
          const targets = Arr.map(recovered, (entry) => `run:${entry.runId}`);
          const turnRows = yield* sql<{
            readonly to_target: string;
            readonly turn: number;
            readonly from_origin: string;
            readonly from_name: string;
            readonly from_run: string | null;
            readonly from_agent: string | null;
          }>`
            SELECT to_target, turn, from_origin, from_name, from_run, from_agent
            FROM collie_thread_messages
            WHERE kind = ${"ask"} AND ${sql.in("to_target", targets)}
            ORDER BY seq ASC
          `.pipe(Effect.orDie);
          const turnByTarget = new Map<
            string,
            {
              readonly turn: number;
              readonly requester: ThreadActor;
            }
          >();
          for (const row of turnRows) {
            if (!turnByTarget.has(row.to_target)) {
              turnByTarget.set(row.to_target, {
                turn: row.turn,
                requester: {
                  origin: row.from_origin,
                  name: row.from_name,
                  run: row.from_run,
                  agent: row.from_agent,
                },
              });
            }
          }
          const initial = new Map<string, ActiveDelegation>();
          for (const entry of recovered) {
            const scope = yield* Scope.make();
            yield* Scope.addFinalizer(scope, entry.teardown);
            const meta = turnByTarget.get(`run:${entry.runId}`);
            initial.set(entry.runId, {
              runId: entry.runId,
              parentRunId: entry.parentRunId,
              task: entry.task,
              project: entry.project,
              thread: entry.thread,
              delegationTurn: meta?.turn ?? 1,
              mode: entry.mode,
              depth: entry.depth,
              requester: meta?.requester ?? entry.requester,
              worktreePath: entry.worktreePath,
              scope,
            });
          }
          yield* SynchronizedRef.set(activeDelegations, initial);
        }
      }

      interface QueuedNotification {
        readonly target: string;
        readonly thread: string;
        readonly seq: number;
        readonly message: string;
        readonly request: string;
        readonly actor: ThreadActor;
        readonly task: string | null;
        readonly project: string | null;
      }

      const notifyQueue = yield* Queue.unbounded<QueuedNotification>();
      const notifyDrainLock = yield* Semaphore.make(1);

      const deliverNotificationBatch = Effect.fn("Collaboration.deliverNotificationBatch")(
        function* (batch: ReadonlyArray<QueuedNotification>) {
          if (batch.length === 0) {
            return;
          }
          const groups = new Map<string, Array<QueuedNotification>>();
          for (const item of batch) {
            const key = `${item.target}\0${item.task ?? ""}\0${item.project ?? ""}`;
            const list = groups.get(key);
            if (list === undefined) {
              groups.set(key, [item]);
            } else {
              list.push(item);
            }
          }
          for (const items of groups.values()) {
            const first = items[0]!;
            const last = items.at(-1)!;
            const text =
              items.length === 1
                ? `[Collie Notify · Thread ${first.thread} #${first.seq}] ${first.actor.name}: ${first.message}`
                : Arr.join(
                    [
                      `[Collie Notify · ${items.length} updates]`,
                      ...Arr.map(
                        items,
                        (one) =>
                          `- [Thread ${one.thread} #${one.seq}] ${one.actor.name}: ${one.message}`,
                      ),
                    ],
                    "\n",
                  );
            yield* deliverer
              .deliver({
                target: first.target,
                text,
                request: `notify:${last.request}`,
                actor: last.actor,
                thread: last.thread,
                task: first.task,
                project: first.project,
                warmOnly: true,
              })
              .pipe(Effect.ignore);
          }
        },
      );

      yield* Effect.forever(
        Effect.gen(function* () {
          const batch = yield* Queue.takeAll(notifyQueue);
          yield* notifyDrainLock.withPermits(1)(
            Effect.gen(function* () {
              const more = yield* Queue.clear(notifyQueue);
              yield* deliverNotificationBatch([...batch, ...more]);
            }),
          );
        }),
      ).pipe(Effect.forkScoped);

      const flushNotifications = notifyDrainLock.withPermits(1)(
        Effect.gen(function* () {
          const pending = yield* Queue.clear(notifyQueue);
          if (pending.length > 0) {
            yield* deliverNotificationBatch(pending);
          }
        }),
      );

      const withThreadLock = <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) =>
        SynchronizedRef.modifyEffect(threadLocks, (map) => {
          const existing = map.get(threadId);
          if (existing !== undefined) {
            return Effect.succeed([existing, map] as const);
          }
          return Effect.map(Semaphore.make(1), (sem) => {
            const next = new Map(map);
            next.set(threadId, sem);
            return [sem, next] as const;
          });
        }).pipe(Effect.flatMap((sem) => sem.withPermits(1)(effect)));

      const readThread = (id: string) =>
        sql<RawThreadRow>`
          SELECT id, task, project, subject, status, delivery_state, owner,
                 owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                 requester_origin, requester_name, requester_run, requester_agent,
                 requester_machine, waiting_run, waiting_agent, waiting_machine, turn_count, hop_count, last_seq,
                 created_at, updated_at
          FROM collie_threads
          WHERE id = ${id}
          LIMIT 1
        `.pipe(
          Effect.map((rows) => (rows[0] === undefined ? null : toThreadRecord(rows[0]))),
          Effect.orDie,
        );

      const readMessages = (threadId: string) =>
        sql<RawMessageRow>`
          SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                 to_target, body, request, decision, spec_revision, at
          FROM collie_thread_messages
          WHERE thread = ${threadId}
          ORDER BY seq ASC
        `.pipe(Effect.map(Arr.map(toThreadMessage)), Effect.orDie);

      const syncWaitControl = (
        runId: string | null,
        agent: string | null,
        machine?: string | null,
      ) =>
        runId === null || (machine !== undefined && machine !== null)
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
                WHERE waiting_run = ${runId} AND waiting_agent = ${agent} AND waiting_machine IS NULL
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
        const rawTo = Str.trim(input.to);
        const question = Str.trim(input.question);
        if (rawTo === "") {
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
        const grant =
          input.grant !== undefined && Str.trim(input.grant) !== "" ? Str.trim(input.grant) : null;
        const inputLockedGrant = grant !== null && isLocked(grant);
        const now = yield* nowIso;
        const createdId =
          input.thread !== undefined
            ? input.thread
            : ctx.preferredThread !== undefined
              ? ctx.preferredThread
              : yield* newThreadId;
        const actorMachine = ctx.actor.machine ?? null;

        const recordStep = sql
          .withTransaction(
            Effect.gen(function* () {
              if (input.thread === undefined) {
                const newTo = inputLockedGrant ? "human" : rawTo;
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
                      priorOpen[0].to_target === newTo &&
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
                      target: newTo,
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
              const effectiveGrant = existing?.grant ?? grant;
              const effectiveTo =
                effectiveGrant !== null && isLocked(effectiveGrant) ? "human" : rawTo;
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
                  prior[0].to_target === effectiveTo &&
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
                  target: effectiveTo,
                  thread: existing,
                  message: toThreadMessage(prior[0]),
                };
              }
              if (existing !== null && existing.turnCount >= MAX_THREAD_TURNS) {
                return { _tag: "turn_cap" as const, thread: existing };
              }
              const nextTurn = (existing?.turnCount ?? 0) + 1;
              const subject =
                existing?.subject ??
                (input.subject !== undefined && Str.trim(input.subject) !== ""
                  ? Str.trim(input.subject)
                  : null);
              const task = existing?.task ?? input.task ?? null;
              const project = existing?.project ?? input.project ?? null;
              const initialRung = inferRung(effectiveTo);
              const seq = yield* nextSeq.pipe(Effect.orDie);
              const inserted = yield* sql<RawMessageRow>`
                INSERT INTO collie_thread_messages (
                  seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                  to_target, body, request, decision, spec_revision, at
                ) VALUES (
                  ${seq}, ${createdId}, ${nextTurn}, ${"ask"},
                  ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                  ${effectiveTo}, ${question}, ${ctx.request}, ${null}, ${null}, ${now}
                )
                RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                          to_target, body, request, decision, spec_revision, at
              `.pipe(Effect.orDie);
              const msg = toThreadMessage(inserted[0]!);
              yield* recordTaskRoomEvent(task, "thread_message", createdId, msg.seq, now).pipe(
                Effect.orDie,
              );
              if (existing === null) {
                yield* sql`
                  INSERT INTO collie_threads (
                    id, task, project, subject, status, delivery_state, owner,
                    owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                    requester_origin, requester_name, requester_run, requester_agent,
                    requester_machine, waiting_run, waiting_agent, waiting_machine,
                    turn_count, hop_count, last_seq, created_at, updated_at
                  ) VALUES (
                    ${createdId}, ${task}, ${project}, ${subject}, ${"open"}, ${"queued"}, ${effectiveTo},
                    ${initialRung}, ${null}, ${0}, ${null}, ${effectiveGrant},
                    ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                    ${actorMachine}, ${null}, ${null}, ${null},
                    ${nextTurn}, ${0}, ${msg.seq}, ${now}, ${now}
                  )
                `.pipe(Effect.orDie);
              } else {
                yield* sql`
                  UPDATE collie_threads
                  SET status = ${"open"},
                      delivery_state = ${"queued"},
                      owner = ${effectiveTo},
                      owner_rung = ${initialRung},
                      owner_agent = ${null},
                      reminded_turn = ${0},
                      decision = ${null},
                      grant_kind = ${effectiveGrant},
                      waiting_run = ${null},
                      waiting_agent = ${null},
                      waiting_machine = ${null},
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
                target: effectiveTo,
                thread: updated,
                message: msg,
              };
            }),
          )
          .pipe(Effect.orDie);

        const prepared = yield* withThreadLock(
          createdId,
          Effect.gen(function* () {
            const recorded = yield* recordStep;
            if (recorded._tag === "not_found") {
              return yield* new ThreadNotFound({ thread: recorded.id });
            }
            if (recorded._tag === "conflict") {
              return yield* new ThreadConflict({ thread: recorded.id, reason: recorded.reason });
            }
            if (recorded._tag === "turn_cap") {
              const existing = recorded.thread;
              if (
                existing.ownerRung === "human" &&
                existing.status === "waiting" &&
                existing.deliveryState === "escalated"
              ) {
                const res: AskResult = {
                  status: "waiting",
                  thread: existing.id,
                  seq: existing.lastSeq,
                  turn: existing.turnCount,
                  waitingOn: "human",
                  ...(existing.decision !== null && { decision: existing.decision }),
                };
                return { _tag: "done" as const, result: res };
              }
              const history = yield* readMessages(existing.id);
              const capReason = `Thread reached maxTurns (${MAX_THREAD_TURNS}); escalating to human.`;
              const prompt = threadContextPrompt(existing, history, capReason, question);
              const nextHop = Math.min(existing.hopCount + 1, MAX_THREAD_HOPS);
              const sent = yield* deliverer.deliver({
                target: "human",
                text: prompt,
                request: `${ctx.request}:turn-cap`,
                actor: ctx.actor,
                thread: existing.id,
                turn: existing.turnCount,
                hopCount: nextHop,
                task: existing.task,
                project: existing.project,
                grant: existing.grant,
                requesterRun: ctx.actor.run ?? existing.requester.run,
                requesterAgent: ctx.actor.agent ?? existing.requester.agent,
              });
              const escalatedAt = yield* nowIso;
              const nextDecision = sent.decision ?? null;
              const capMsg = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const escSeq = yield* nextSeq;
                    const inserted = yield* sql<RawMessageRow>`
                      INSERT INTO collie_thread_messages (
                        seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                        to_target, body, request, decision, spec_revision, at
                      ) VALUES (
                        ${escSeq}, ${existing.id}, ${existing.turnCount}, ${"escalate"},
                        ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                        ${"human"}, ${`${capReason} Follow-up: ${question}`}, ${ctx.request},
                        ${nextDecision}, ${null}, ${escalatedAt}
                      )
                      RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                                to_target, body, request, decision, spec_revision, at
                    `;
                    yield* sql`
                      UPDATE collie_threads
                      SET status = ${"waiting"},
                          delivery_state = ${"escalated"},
                          owner = ${"human"},
                          owner_rung = ${"human"},
                          owner_agent = ${null},
                          reminded_turn = ${0},
                          decision = ${nextDecision},
                          hop_count = ${nextHop},
                          waiting_run = ${ctx.actor.run},
                          waiting_agent = ${ctx.actor.agent},
                          waiting_machine = ${actorMachine},
                          last_seq = ${inserted[0]!.seq},
                          updated_at = ${escalatedAt}
                      WHERE id = ${existing.id}
                    `;
                    yield* recordTaskRoomEvent(
                      existing.task,
                      "thread_message",
                      existing.id,
                      inserted[0]!.seq,
                      escalatedAt,
                    );
                    return toThreadMessage(inserted[0]!);
                  }),
                )
                .pipe(Effect.orDie);
              yield* syncWaitControl(ctx.actor.run, ctx.actor.agent, actorMachine);
              const updated = (yield* readThread(existing.id)) ?? existing;
              const capEvent: ThreadEvent = { _tag: "Message", thread: updated, message: capMsg };
              yield* published(capEvent);
              const res: AskResult = {
                status: "waiting",
                thread: existing.id,
                seq: capMsg.seq,
                turn: existing.turnCount,
                waitingOn: "human",
                ...(nextDecision !== null && { decision: nextDecision }),
              };
              return { _tag: "done" as const, result: res };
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
                return { _tag: "done" as const, result: res };
              }
            }

            const key = waiterKey(recorded.thread.id, recorded.message.turn);
            const waiter = yield* Deferred.make<InlineResolution>();
            yield* Ref.update(waiters, (map) => {
              const next = new Map(map);
              next.set(key, waiter);
              return next;
            });
            const dropWaiter = Ref.update(waiters, (map) => {
              const next = new Map(map);
              if (next.get(key) === waiter) {
                next.delete(key);
              }
              return next;
            });

            let resolvedTarget = recorded.thread.owner;
            let resolvedRung = recorded.thread.ownerRung;
            let decisionId = recorded.thread.decision;
            if (!recorded.duplicate || recorded.thread.deliveryState === "failed") {
              const sentResult = yield* deliverer
                .deliver({
                  target: recorded.target,
                  text: inquiryPrompt(recorded.thread, recorded.message),
                  request: `${ctx.request}:deliver`,
                  actor: ctx.actor,
                  thread: recorded.thread.id,
                  turn: recorded.message.turn,
                  hopCount: recorded.thread.hopCount,
                  task: recorded.thread.task,
                  project: recorded.thread.project,
                  grant: recorded.thread.grant,
                  requesterRun: ctx.actor.run ?? recorded.thread.requester.run,
                  requesterAgent: ctx.actor.agent ?? recorded.thread.requester.agent,
                })
                .pipe(Effect.result);
              if (Result.isFailure(sentResult)) {
                yield* dropWaiter;
                const err = sentResult.failure;
                if (recorded.opened) {
                  yield* sql
                    .withTransaction(
                      Effect.gen(function* () {
                        yield* sql`DELETE FROM collie_task_room_events WHERE kind = 'thread_message' AND ref_id = ${recorded.thread.id}`;
                        yield* sql`DELETE FROM collie_thread_messages WHERE thread = ${recorded.thread.id}`;
                        yield* sql`DELETE FROM collie_threads WHERE id = ${recorded.thread.id}`;
                      }),
                    )
                    .pipe(Effect.orDie);
                } else {
                  const failedAt = yield* nowIso;
                  yield* sql
                    .withTransaction(
                      Effect.gen(function* () {
                        const failedSeq = yield* nextSeq;
                        yield* sql`
                          UPDATE collie_threads
                          SET delivery_state = ${"failed"},
                              last_seq = ${failedSeq},
                              updated_at = ${failedAt}
                          WHERE id = ${recorded.thread.id}
                        `;
                      }),
                    )
                    .pipe(Effect.orDie);
                }
                return yield* err;
              }
              const sent = sentResult.success;
              resolvedTarget = sent.resolvedTarget;
              resolvedRung = sent.ownerRung ?? inferRung(resolvedTarget);
              decisionId = sent.decision !== undefined ? sent.decision : null;
              const deliveredAt = yield* nowIso;
              if (!sent.delivered) {
                yield* dropWaiter;
                yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      const failedSeq = yield* nextSeq;
                      yield* sql`
                        UPDATE collie_threads
                        SET delivery_state = ${"failed"},
                            owner = ${resolvedTarget},
                            owner_rung = ${resolvedRung},
                            owner_agent = ${null},
                            last_seq = ${failedSeq},
                            updated_at = ${deliveredAt}
                        WHERE id = ${recorded.thread.id}
                      `;
                    }),
                  )
                  .pipe(Effect.orDie);
                return yield* new ThreadTargetUnavailable({
                  target: recorded.target,
                  reason: sent.why ?? `Target ${recorded.target} is not available for delivery.`,
                });
              }
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const deliveredSeq = yield* nextSeq;
                    yield* sql`
                      UPDATE collie_threads
                      SET delivery_state = CASE WHEN ${sent.held === true ? 1 : 0} = 1 THEN 'queued' WHEN delivery_state IN ('queued', 'failed') THEN 'delivered' ELSE delivery_state END,
                          owner = ${resolvedTarget},
                          owner_rung = ${resolvedRung},
                          owner_agent = ${sent.ownerAgent ?? null},
                          decision = ${decisionId},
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
              yield* published(event);
            }

            if (resolvedRung === "human") {
              const waitingAt = yield* nowIso;
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const waitSeq = yield* nextSeq;
                    yield* sql`
                      UPDATE collie_threads
                      SET status = ${"waiting"},
                          waiting_run = ${ctx.actor.run},
                          waiting_agent = ${ctx.actor.agent},
                          waiting_machine = ${actorMachine},
                          last_seq = ${waitSeq},
                          updated_at = ${waitingAt}
                      WHERE id = ${recorded.thread.id}
                    `;
                    yield* dropWaiter;
                  }),
                )
                .pipe(Effect.orDie);
              yield* syncWaitControl(ctx.actor.run, ctx.actor.agent, actorMachine);
              const res: AskResult = {
                status: "waiting",
                thread: recorded.thread.id,
                seq: recorded.message.seq,
                turn: recorded.message.turn,
                waitingOn: resolvedTarget,
                ...(decisionId !== null && { decision: decisionId }),
              };
              return { _tag: "done" as const, result: res };
            }

            return {
              _tag: "wait" as const,
              recorded,
              waiter,
              cleanupWaiter: dropWaiter,
              resolvedTarget,
              decisionId,
            };
          }),
        );

        if (prepared._tag === "done") {
          return prepared.result;
        }

        const { recorded, waiter, cleanupWaiter, resolvedTarget, decisionId } = prepared;
        return yield* Effect.ensuring(
          Effect.gen(function* () {
            const waitDuration = clampWait(configuredWait, input.waitSeconds);
            const resolved =
              Duration.toMillis(waitDuration) === 0
                ? yield* Deferred.poll(waiter).pipe(
                    Effect.flatMap(
                      Option.match({
                        onNone: () => Effect.succeed(Option.none<InlineResolution>()),
                        onSome: (eff) => eff.pipe(Effect.asSome),
                      }),
                    ),
                  )
                : yield* Deferred.await(waiter).pipe(Effect.timeoutOption(waitDuration));

            if (Option.isSome(resolved)) {
              if (resolved.value._tag === "replied") {
                const res: AskResult = {
                  status: "answered",
                  thread: recorded.thread.id,
                  seq: resolved.value.message.seq,
                  turn: recorded.message.turn,
                  reply: resolved.value.message,
                };
                return res;
              }
              if (resolved.value._tag === "escalated") {
                const res: AskResult = {
                  status: "waiting",
                  thread: recorded.thread.id,
                  seq: recorded.message.seq,
                  turn: recorded.message.turn,
                  waitingOn: resolved.value.waitingOn,
                  ...(resolved.value.decision !== null && { decision: resolved.value.decision }),
                };
                return res;
              }
              return yield* new ThreadTargetUnavailable({
                target: resolvedTarget,
                reason: `Target ${resolvedTarget} timed out without answering.`,
              });
            }

            const raced = yield* withThreadLock(
              recorded.thread.id,
              Effect.gen(function* () {
                const waitingAt = yield* nowIso;
                return yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      const latestReply = yield* latestReplyFor(
                        recorded.thread.id,
                        recorded.message.turn,
                      );
                      if (latestReply !== null) {
                        return { _tag: "replied" as const, reply: latestReply };
                      }
                      const latest = yield* readThread(recorded.thread.id);
                      const waitSeq = yield* nextSeq;
                      yield* sql`
                        UPDATE collie_threads
                        SET status = CASE WHEN status = 'open' THEN 'waiting' ELSE status END,
                            waiting_run = ${ctx.actor.run},
                            waiting_agent = ${ctx.actor.agent},
                            waiting_machine = ${actorMachine},
                            last_seq = ${waitSeq},
                            updated_at = ${waitingAt}
                        WHERE id = ${recorded.thread.id}
                      `;
                      yield* cleanupWaiter;
                      return {
                        _tag: "waiting" as const,
                        waitingOn: latest?.owner ?? resolvedTarget,
                        decision: latest?.decision ?? decisionId,
                      };
                    }),
                  )
                  .pipe(Effect.orDie);
              }),
            );

            if (raced._tag === "replied") {
              const res: AskResult = {
                status: "answered",
                thread: recorded.thread.id,
                seq: raced.reply.seq,
                turn: recorded.message.turn,
                reply: raced.reply,
              };
              return res;
            }

            yield* syncWaitControl(ctx.actor.run, ctx.actor.agent, actorMachine);
            const res: AskResult = {
              status: "waiting",
              thread: recorded.thread.id,
              seq: recorded.message.seq,
              turn: recorded.message.turn,
              waitingOn: raced.waitingOn,
              ...(raced.decision !== null && { decision: raced.decision }),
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
        const emptyAbout: ReadonlyArray<string> = [];
        const decisionDraft =
          input.decision === undefined
            ? null
            : Predicate.isString(input.decision)
              ? { text: Str.trim(input.decision), about: emptyAbout }
              : {
                  text: Str.trim(input.decision.text),
                  about: input.decision.about ?? emptyAbout,
                };
        if (decisionDraft !== null && decisionDraft.text === "") {
          return yield* new ThreadInvalidInput({
            reason: "`decision` text must not be empty.",
          });
        }
        const specDraft =
          input.spec_revision === undefined
            ? null
            : {
                text: Str.trim(input.spec_revision.text),
                expected: input.spec_revision.expected,
                rationale:
                  input.spec_revision.rationale === undefined
                    ? null
                    : Str.trim(input.spec_revision.rationale) || null,
              };
        if (specDraft !== null && specDraft.text === "") {
          return yield* new ThreadInvalidInput({
            reason: "`spec_revision.text` must not be empty.",
          });
        }
        if (specDraft !== null) {
          const parsedTickets = ticketsInSpec(specDraft.text);
          const seenIds = new Set<string>();
          for (const ticket of parsedTickets) {
            if (seenIds.has(ticket.id)) {
              return yield* new ThreadInvalidInput({
                reason: `Duplicate ticket id "${ticket.id}" in spec_revision.`,
              });
            }
            seenIds.add(ticket.id);
          }
        }
        return yield* withThreadLock(
          threadId,
          Effect.gen(function* () {
            const activeHelper =
              ctx.actor.run === null
                ? undefined
                : (yield* SynchronizedRef.get(activeDelegations)).get(ctx.actor.run);
            const helperDelegation =
              activeHelper !== undefined && activeHelper.thread === threadId
                ? activeHelper
                : undefined;
            const now = yield* nowIso;
            const candidateDecisionId = decisionDraft === null ? null : yield* newDecisionPostId;
            const settled = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const existing = yield* readThread(threadId);
                  if (existing === null) {
                    return { _tag: "not_found" as const };
                  }
                  if (
                    existing.grant !== null &&
                    isLocked(existing.grant) &&
                    !isHumanReplyOrigin(ctx.actor.origin)
                  ) {
                    return {
                      _tag: "grant_locked" as const,
                      grant: existing.grant,
                      target: existing.owner,
                    };
                  }
                  const prior = yield* sql<RawMessageRow>`
                    SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                           to_target, body, request, decision, spec_revision, at
                    FROM collie_thread_messages
                    WHERE thread = ${threadId} AND request = ${ctx.request}
                    LIMIT 1
                  `;
                  if (prior[0] !== undefined) {
                    const priorDecisionRows =
                      prior[0].decision !== null && existing.task !== null
                        ? yield* sql<{ readonly record: string }>`
                            SELECT record
                            FROM collie_task_posts
                            WHERE task = ${existing.task} AND id = ${prior[0].decision}
                            LIMIT 1
                          `
                        : [];
                    const priorDecisionPost =
                      priorDecisionRows[0] === undefined
                        ? null
                        : Option.getOrNull(decodeTaskPost(priorDecisionRows[0].record));
                    const sameDecision =
                      decisionDraft === null
                        ? priorDecisionPost === null
                        : priorDecisionPost !== null &&
                          priorDecisionPost.text === decisionDraft.text &&
                          Arr.join(priorDecisionPost.about, "\0") ===
                            Arr.join(decisionDraft.about, "\0");
                    let sameSpec = false;
                    let sameBody = false;
                    let priorDiff: SpecDiffSummary | null = null;
                    if (specDraft === null) {
                      sameSpec = prior[0].spec_revision === null;
                      sameBody = prior[0].body === answer;
                    } else if (prior[0].spec_revision !== null && existing.task !== null) {
                      const priorSpecRows = yield* sql<{ readonly record: string }>`
                        SELECT record
                        FROM collie_task_specs
                        WHERE task = ${existing.task} AND revision = ${prior[0].spec_revision}
                        LIMIT 1
                      `;
                      const priorSpec =
                        priorSpecRows[0] === undefined
                          ? null
                          : Option.getOrNull(decodeTaskSpec(priorSpecRows[0].record));
                      if (
                        priorSpec !== null &&
                        priorSpec.text === specDraft.text &&
                        priorSpec.rationale === specDraft.rationale
                      ) {
                        const prevRev = prior[0].spec_revision - 1;
                        const prevSpecRows =
                          prevRev > 0
                            ? yield* sql<{ readonly record: string }>`
                                SELECT record
                                FROM collie_task_specs
                                WHERE task = ${existing.task} AND revision = ${prevRev}
                                LIMIT 1
                              `
                            : [];
                        const prevSpec =
                          prevSpecRows[0] === undefined
                            ? null
                            : Option.getOrNull(decodeTaskSpec(prevSpecRows[0].record));
                        priorDiff = summarizeSpecDiff(
                          compareSpecs(prevSpec ?? emptySpecRevision(existing.task), priorSpec),
                        );
                        sameSpec = true;
                        sameBody = prior[0].body === `${answer}\n\n${priorDiff.summary}`;
                      }
                    }
                    const sameArgs =
                      prior[0].kind === "reply" &&
                      sameActor(prior[0], ctx.actor) &&
                      sameBody &&
                      sameDecision &&
                      sameSpec;
                    if (!sameArgs) {
                      return {
                        _tag: "conflict" as const,
                        reason: `Request ${ctx.request} was already used on thread ${threadId} with different arguments.`,
                      };
                    }
                    const noSpec: TaskSpec | null = null;
                    const noComparison: SpecComparison | null = null;
                    return {
                      _tag: "ok" as const,
                      duplicate: true,
                      isHelperFinalReport: false,
                      previousOwner: existing.owner,
                      previousOwnerRung: existing.ownerRung,
                      previousOwnerAgent: existing.ownerAgent,
                      previousDeliveryState: existing.deliveryState,
                      previousWaitingRun: existing.waitingRun,
                      previousWaitingAgent: existing.waitingAgent,
                      recordedDecision: priorDecisionPost?.id ?? null,
                      recordedSpec: noSpec,
                      specComparison: noComparison,
                      specDiff: priorDiff,
                      recordedSpecRevision: prior[0].spec_revision,
                      thread: existing,
                      message: toThreadMessage(prior[0]),
                    };
                  }
                  const isAnsweringOpenQuestionToHelper =
                    helperDelegation !== undefined &&
                    (existing.status === "open" ||
                      existing.status === "waiting" ||
                      existing.status === "escalated") &&
                    (existing.owner === `run:${helperDelegation.runId}` ||
                      Str.startsWith(`run:${helperDelegation.runId}:`)(existing.owner)) &&
                    (existing.waitingRun !== null ||
                      existing.status === "open" ||
                      existing.turnCount !== helperDelegation.delegationTurn);
                  const isHelperFinalReport =
                    helperDelegation !== undefined && !isAnsweringOpenQuestionToHelper;
                  if (
                    !isHelperFinalReport &&
                    existing.status !== "open" &&
                    existing.status !== "waiting" &&
                    existing.status !== "escalated"
                  ) {
                    return {
                      _tag: "conflict" as const,
                      reason: `Thread ${threadId} is ${existing.status} and has no open turn awaiting a reply.`,
                    };
                  }
                  if (
                    ctx.expectedTurn !== undefined &&
                    ctx.expectedTurn !== null &&
                    existing.turnCount !== ctx.expectedTurn
                  ) {
                    return {
                      _tag: "conflict" as const,
                      reason: `Thread ${threadId} is on turn ${existing.turnCount}, not turn ${ctx.expectedTurn}.`,
                    };
                  }
                  if (
                    ctx.expectedDecision !== undefined &&
                    ctx.expectedDecision !== null &&
                    existing.decision !== ctx.expectedDecision
                  ) {
                    return {
                      _tag: "conflict" as const,
                      reason: `Thread ${threadId} is no longer waiting on decision ${ctx.expectedDecision}.`,
                    };
                  }
                  if ((decisionDraft !== null || specDraft !== null) && existing.task === null) {
                    return {
                      _tag: "invalid_input" as const,
                      reason: `Thread ${threadId} does not belong to a Task, so a Task Decision or Spec revision cannot be recorded on it.`,
                    };
                  }
                  let recordedSpec: TaskSpec | null = null;
                  let specComparison: SpecComparison | null = null;
                  let specDiff: SpecDiffSummary | null = null;
                  if (specDraft !== null && existing.task !== null) {
                    const latestRows = yield* sql<{ readonly record: string }>`
                      SELECT record
                      FROM collie_task_specs
                      WHERE task = ${existing.task}
                      ORDER BY revision DESC
                      LIMIT 1
                    `;
                    const baseSpec =
                      latestRows[0] === undefined
                        ? null
                        : Option.getOrNull(decodeTaskSpec(latestRows[0].record));
                    const currentRevision = baseSpec?.revision ?? 0;
                    if (
                      specDraft.expected !== undefined &&
                      currentRevision !== specDraft.expected
                    ) {
                      return {
                        _tag: "conflict" as const,
                        reason: `Spec revision conflict on Task ${existing.task}: expected revision ${specDraft.expected}, current is ${currentRevision}.`,
                      };
                    }
                    const parsed = ticketsInSpec(specDraft.text);
                    const tickets = parsed.length > 0 ? parsed : (baseSpec?.tickets ?? []);
                    const nextRevision = currentRevision + 1;
                    const nextSpec: TaskSpec = {
                      task: existing.task,
                      revision: nextRevision,
                      at: now,
                      actor: ctx.actor.name,
                      rationale: specDraft.rationale,
                      text: specDraft.text,
                      tickets,
                      source: {
                        kind: "edit",
                        run: ctx.actor.run,
                        machine: null,
                        plan: null,
                        planDigest: null,
                        from: baseSpec?.revision ?? null,
                      },
                      digest: specDigestOf(specDraft.text, tickets),
                    };
                    yield* sql`
                      INSERT INTO collie_task_specs (task, revision, record, at)
                      VALUES (${nextSpec.task}, ${nextSpec.revision}, ${encodeTaskSpec(nextSpec)}, ${nextSpec.at})
                    `;
                    yield* recordTaskRoomEvent(
                      nextSpec.task,
                      "spec_revision",
                      nextSpec.task,
                      nextSpec.revision,
                      nextSpec.at,
                    );
                    recordedSpec = nextSpec;
                    specComparison = compareSpecs(
                      baseSpec ?? emptySpecRevision(existing.task),
                      nextSpec,
                    );
                    specDiff = summarizeSpecDiff(specComparison);
                  }
                  let recordedDecision: string | null = null;
                  if (
                    decisionDraft !== null &&
                    existing.task !== null &&
                    candidateDecisionId !== null
                  ) {
                    const lastPost = yield* sql<{ readonly seq: number }>`
                      SELECT COALESCE(MAX(seq), 0) AS seq
                      FROM collie_task_posts
                      WHERE task = ${existing.task}
                    `;
                    const nextPostSeq = (lastPost[0]?.seq ?? 0) + 1;
                    const decisionPost: TaskPost = {
                      task: existing.task,
                      seq: nextPostSeq,
                      id: candidateDecisionId,
                      kind: "decision",
                      at: now,
                      actor: {
                        by: ctx.actor.name,
                        kind: isHumanReplyOrigin(ctx.actor.origin)
                          ? "human"
                          : ctx.actor.origin === "host"
                            ? "host"
                            : "agent",
                      },
                      text: decisionDraft.text,
                      source: {
                        kind: "decision",
                        run: ctx.actor.run,
                        agent: ctx.actor.agent,
                        machine: null,
                        revision: recordedSpec?.revision ?? null,
                        decision: candidateDecisionId,
                        report: null,
                        ref: threadId,
                      },
                      about: [...decisionDraft.about],
                      question: false,
                    };
                    yield* sql`
                      INSERT INTO collie_task_posts (task, seq, id, at, record)
                      VALUES (${decisionPost.task}, ${decisionPost.seq}, ${decisionPost.id}, ${decisionPost.at}, ${encodeTaskPost(decisionPost)})
                    `;
                    yield* recordTaskRoomEvent(
                      decisionPost.task,
                      "decision",
                      decisionPost.id,
                      decisionPost.seq,
                      decisionPost.at,
                    );
                    recordedDecision = candidateDecisionId;
                  }
                  const target =
                    isHelperFinalReport && helperDelegation !== undefined
                      ? helperDelegation.parentRunId !== null
                        ? `run:${helperDelegation.parentRunId}`
                        : helperDelegation.requester.name
                      : existing.waitingRun !== null
                        ? `run:${existing.waitingRun}`
                        : existing.requester.run !== null
                          ? `run:${existing.requester.run}`
                          : existing.requester.name;
                  const seq = yield* nextSeq;
                  const messageDecision = recordedDecision ?? existing.decision;
                  const messageSpecRevision = recordedSpec?.revision ?? null;
                  const deliveredBody =
                    specDiff === null ? answer : `${answer}\n\n${specDiff.summary}`;
                  const inserted = yield* sql<RawMessageRow>`
                    INSERT INTO collie_thread_messages (
                      seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                      to_target, body, request, decision, spec_revision, at
                    ) VALUES (
                      ${seq}, ${threadId}, ${existing.turnCount}, ${"reply"},
                      ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                      ${target}, ${deliveredBody}, ${ctx.request}, ${messageDecision}, ${messageSpecRevision}, ${now}
                    )
                    RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                              to_target, body, request, decision, spec_revision, at
                  `;
                  const msg = toThreadMessage(inserted[0]!);
                  yield* recordTaskRoomEvent(
                    existing.task,
                    "thread_message",
                    threadId,
                    msg.seq,
                    now,
                  );
                  yield* sql`
                    UPDATE collie_threads
                    SET status = ${"answered"},
                        delivery_state = ${"answered"},
                        owner_agent = ${null},
                        waiting_run = ${null},
                        waiting_agent = ${null},
                        waiting_machine = ${null},
                        last_seq = ${msg.seq},
                        updated_at = ${now}
                    WHERE id = ${threadId}
                  `;
                  const updated = (yield* readThread(threadId))!;
                  return {
                    _tag: "ok" as const,
                    duplicate: false,
                    isHelperFinalReport,
                    previousOwner: existing.owner,
                    previousOwnerRung: existing.ownerRung,
                    previousOwnerAgent: existing.ownerAgent,
                    previousDeliveryState: existing.deliveryState,
                    previousWaitingRun: existing.waitingRun,
                    previousWaitingAgent: existing.waitingAgent,
                    previousWaitingMachine:
                      existing.waitingMachine ?? existing.requester.machine ?? null,
                    recordedDecision,
                    recordedSpec,
                    specComparison,
                    specDiff,
                    recordedSpecRevision: messageSpecRevision,
                    thread: updated,
                    message: msg,
                  };
                }),
              )
              .pipe(Effect.orDie);

            if (settled._tag === "not_found") {
              return yield* new ThreadNotFound({ thread: threadId });
            }
            if (settled._tag === "invalid_input") {
              return yield* new ThreadInvalidInput({ reason: settled.reason });
            }
            if (settled._tag === "grant_locked") {
              return yield* new ThreadGrantLocked({
                grant: settled.grant,
                target: settled.target,
                reason: `Grant "${settled.grant}" is locked to human approval and cannot be answered from origin "${ctx.actor.origin}".`,
              });
            }
            if (settled._tag === "conflict") {
              return yield* new ThreadConflict({ thread: threadId, reason: settled.reason });
            }

            if (
              !settled.duplicate &&
              settled.thread.task !== null &&
              (settled.recordedDecision !== null || settled.recordedSpec !== null)
            ) {
              yield* notifyTaskChanged(settled.thread.task);
            }
            if (
              !settled.duplicate &&
              settled.thread.task !== null &&
              settled.recordedSpec !== null &&
              settled.specComparison !== null &&
              hooks?.syncTaskSpec !== undefined
            ) {
              yield* hooks
                .syncTaskSpec(settled.thread.task, settled.recordedSpec, settled.specComparison)
                .pipe(Effect.ignore);
            }

            if (settled.previousWaitingRun !== null) {
              yield* syncWaitControl(
                settled.previousWaitingRun,
                settled.previousWaitingAgent,
                settled.previousWaitingMachine,
              );
            }

            const settledEvent: ThreadEvent = {
              _tag: "Settled",
              thread: settled.thread,
              message: settled.message,
            };
            yield* published(settledEvent);
            if (!settled.duplicate && inbox !== undefined) {
              yield* inbox.drop(threadId);
            }

            const key = waiterKey(threadId, settled.message.turn);
            const inlineWaiter = (yield* Ref.get(waiters)).get(key);
            let woke = false;
            if (settled.previousWaitingRun === null && inlineWaiter !== undefined) {
              woke = yield* Deferred.succeed(inlineWaiter, {
                _tag: "replied",
                message: settled.message,
              });
            } else if (!settled.duplicate) {
              const wakeRun =
                settled.isHelperFinalReport && helperDelegation !== undefined
                  ? helperDelegation.parentRunId
                  : (settled.previousWaitingRun ?? settled.thread.requester.run);
              const wakeAgent =
                settled.isHelperFinalReport && helperDelegation !== undefined
                  ? helperDelegation.requester.agent
                  : (settled.previousWaitingAgent ?? settled.thread.requester.agent);
              const wakeMachine =
                settled.isHelperFinalReport && helperDelegation !== undefined
                  ? (helperDelegation.requester.machine ?? null)
                  : (settled.previousWaitingMachine ?? settled.thread.requester.machine ?? null);
              if (wakeRun !== null) {
                const target =
                  wakeAgent !== null ? `run:${wakeRun}:${wakeAgent}` : `run:${wakeRun}`;
                const sent = yield* deliverer
                  .deliver({
                    target,
                    text: replyPrompt(settled.thread, settled.message),
                    request: `${ctx.request}:wake:${target}`,
                    actor: ctx.actor,
                    thread: threadId,
                    task: settled.thread.task,
                    project: settled.thread.project,
                    ...(wakeMachine !== null && { requesterMachine: wakeMachine }),
                  })
                  .pipe(Effect.result);
                woke = Result.isSuccess(sent) && sent.success.delivered;
              }
            }
            if (
              !settled.duplicate &&
              settled.isHelperFinalReport &&
              helperDelegation !== undefined
            ) {
              yield* closeDelegation(helperDelegation.runId);
            }
            if (
              !settled.duplicate &&
              isHumanReplyOrigin(ctx.actor.origin) &&
              settled.previousOwnerRung !== "human" &&
              settled.previousDeliveryState === "delivered"
            ) {
              const displaced = agentTarget(settled.previousOwner, settled.previousOwnerAgent);
              yield* deliverer
                .deliver({
                  target: displaced,
                  text: humanAnsweredPrompt(settled.thread, settled.message),
                  request: `${ctx.request}:answered:${displaced}`,
                  actor: ctx.actor,
                  thread: threadId,
                  task: settled.thread.task,
                  project: settled.thread.project,
                  warmOnly: true,
                })
                .pipe(Effect.ignore);
            }

            const res: ReplyResult = {
              status: "answered",
              thread: threadId,
              seq: settled.message.seq,
              turn: settled.message.turn,
              woke,
              ...(settled.recordedDecision !== null && { decision: settled.recordedDecision }),
              ...(settled.recordedSpecRevision !== null && {
                specRevision: settled.recordedSpecRevision,
              }),
              ...(settled.specDiff !== null && { specDiff: settled.specDiff }),
            };
            return res;
          }),
        );
      });

      const performEscalate = Effect.fn("Collaboration.performEscalate")(function* (
        threadId: string,
        requestedTo: EscalateTarget,
        reason: string,
        ctx: EscalateContext,
        options: { readonly allowFallback: boolean },
      ) {
        const existing = yield* readThread(threadId);
        if (existing === null) {
          return yield* new ThreadNotFound({ thread: threadId });
        }
        const prior = yield* sql<RawMessageRow>`
          SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                 to_target, body, request, decision, spec_revision, at
          FROM collie_thread_messages
          WHERE thread = ${threadId} AND request = ${ctx.request}
          LIMIT 1
        `.pipe(Effect.orDie);
        if (prior[0] !== undefined) {
          const sameArgs =
            prior[0].kind === "escalate" &&
            sameActor(prior[0], ctx.actor) &&
            prior[0].body === reason;
          if (!sameArgs) {
            return yield* new ThreadConflict({
              thread: threadId,
              reason: `Request ${ctx.request} was already used on thread ${threadId} with different arguments.`,
            });
          }
          const dup: EscalateResult = {
            status: "escalated",
            thread: threadId,
            seq: prior[0].seq,
            turn: prior[0].turn,
            hopCount: existing.hopCount,
            owner: existing.owner,
            decision: existing.decision,
          };
          return dup;
        }
        if (
          existing.status !== "open" &&
          existing.status !== "waiting" &&
          existing.status !== "escalated"
        ) {
          return yield* new ThreadConflict({
            thread: threadId,
            reason: `Thread ${threadId} is ${existing.status} and cannot be escalated.`,
          });
        }
        if (existing.ownerRung === "human") {
          return yield* new ThreadConflict({
            thread: threadId,
            reason: `Thread ${threadId} is already escalated to human.`,
          });
        }
        if (rungRank(requestedTo) <= rungRank(existing.ownerRung)) {
          return yield* new ThreadInvalidInput({
            reason: `Cannot escalate Thread ${threadId} from ${existing.ownerRung} to ${requestedTo}; escalation must move up the authority ladder (task -> pm -> human).`,
          });
        }
        const hitsHopCap =
          existing.hopCount >= MAX_THREAD_HOPS ||
          (existing.hopCount + 1 >= MAX_THREAD_HOPS && requestedTo !== "human");
        const effectiveTo: EscalateTarget = hitsHopCap ? "human" : requestedTo;
        const effectiveReason =
          hitsHopCap && requestedTo !== "human"
            ? `${reason} (Auto-escalated to human: maxHops ${MAX_THREAD_HOPS} reached)`
            : reason;
        const nextHop = Math.min(existing.hopCount + 1, MAX_THREAD_HOPS);
        const history = yield* readMessages(threadId);
        const prompt = threadContextPrompt(existing, history, effectiveReason);
        const sent = yield* deliverer.deliver({
          target: effectiveTo,
          text: prompt,
          request: `${ctx.request}:escalate`,
          actor: ctx.actor,
          thread: threadId,
          turn: existing.turnCount,
          hopCount: nextHop,
          task: existing.task,
          project: existing.project,
          grant: existing.grant,
          requesterRun: existing.waitingRun ?? existing.requester.run,
          requesterAgent: existing.waitingAgent ?? existing.requester.agent,
          allowFallback: options.allowFallback,
        });
        if (!sent.delivered) {
          return yield* new ThreadTargetUnavailable({
            target: effectiveTo,
            reason: sent.why ?? `Escalation target ${effectiveTo} is not available.`,
          });
        }
        if (inbox !== undefined && sent.held !== true) {
          yield* inbox.drop(threadId);
        }
        const sentRung = sent.ownerRung ?? inferRung(sent.resolvedTarget);
        const now = yield* nowIso;
        const nextDecision =
          sent.decision !== undefined
            ? sent.decision
            : sentRung === "human"
              ? null
              : existing.decision;
        const waitingRun = existing.waitingRun ?? existing.requester.run;
        const waitingAgent = existing.waitingAgent ?? existing.requester.agent;
        const msg = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const seq = yield* nextSeq;
              const inserted = yield* sql<RawMessageRow>`
                INSERT INTO collie_thread_messages (
                  seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                  to_target, body, request, decision, spec_revision, at
                ) VALUES (
                  ${seq}, ${threadId}, ${existing.turnCount}, ${"escalate"},
                  ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                  ${sent.resolvedTarget}, ${effectiveReason}, ${ctx.request},
                  ${nextDecision}, ${null}, ${now}
                )
                RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                          to_target, body, request, decision, spec_revision, at
              `;
              yield* sql`
                UPDATE collie_threads
                SET status = ${"escalated"},
                    delivery_state = ${sentRung === "human" ? "escalated" : sent.held === true ? "queued" : "delivered"},
                    owner = ${sent.resolvedTarget},
                    owner_rung = ${sentRung},
                    owner_agent = ${sent.ownerAgent ?? null},
                    reminded_turn = ${0},
                    hop_count = ${nextHop},
                    decision = ${nextDecision},
                    waiting_run = ${sentRung === "human" ? waitingRun : existing.waitingRun},
                    waiting_agent = ${sentRung === "human" ? waitingAgent : existing.waitingAgent},
                    waiting_machine = ${sentRung === "human" ? (existing.waitingMachine ?? existing.requester.machine ?? null) : (existing.waitingMachine ?? null)},
                    last_seq = ${inserted[0]!.seq},
                    updated_at = ${now}
                WHERE id = ${threadId}
              `;
              yield* recordTaskRoomEvent(
                existing.task,
                "thread_message",
                threadId,
                inserted[0]!.seq,
                now,
              );
              return toThreadMessage(inserted[0]!);
            }),
          )
          .pipe(Effect.orDie);

        if (sentRung === "human" && waitingRun !== null) {
          yield* syncWaitControl(waitingRun, waitingAgent);
          const key = waiterKey(threadId, existing.turnCount);
          const inlineWaiter = (yield* Ref.get(waiters)).get(key);
          if (inlineWaiter !== undefined) {
            yield* Deferred.succeed(inlineWaiter, {
              _tag: "escalated",
              waitingOn: sent.resolvedTarget,
              decision: nextDecision,
            });
          }
        }

        const updated = (yield* readThread(threadId)) ?? existing;
        const escEvent: ThreadEvent = { _tag: "Message", thread: updated, message: msg };
        yield* published(escEvent);

        const res: EscalateResult = {
          status: "escalated",
          thread: threadId,
          seq: msg.seq,
          turn: existing.turnCount,
          hopCount: nextHop,
          owner: sent.resolvedTarget,
          decision: nextDecision,
        };
        return res;
      });

      const escalate = Effect.fn("Collaboration.escalate")(function* (
        input: EscalateInput,
        ctx: EscalateContext,
      ) {
        const threadId = Str.trim(input.thread);
        const reason = Str.trim(input.reason);
        if (threadId === "") {
          return yield* new ThreadInvalidInput({ reason: "`thread` must not be empty." });
        }
        if (reason === "") {
          return yield* new ThreadInvalidInput({ reason: "`reason` must not be empty." });
        }
        return yield* withThreadLock(
          threadId,
          performEscalate(threadId, input.to, reason, ctx, { allowFallback: false }),
        );
      });

      const onAgentIdle = Effect.fn("Collaboration.onAgentIdle")(function* (agent: string) {
        const rows = yield* sql<RawThreadRow>`
          SELECT id, task, project, subject, status, delivery_state, owner,
                 owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                 requester_origin, requester_name, requester_run, requester_agent,
                 requester_machine, waiting_run, waiting_agent, waiting_machine, turn_count, hop_count, last_seq,
                 created_at, updated_at
          FROM collie_threads
          WHERE owner_agent = ${agent}
            AND delivery_state = 'delivered'
            AND status IN ('open', 'waiting', 'escalated')
          ORDER BY updated_at ASC
        `.pipe(Effect.orDie);
        for (const row of rows) {
          yield* withThreadLock(
            row.id,
            Effect.gen(function* () {
              const current = yield* readThread(row.id);
              if (
                current === null ||
                current.ownerAgent !== agent ||
                current.deliveryState !== "delivered" ||
                (current.status !== "open" &&
                  current.status !== "waiting" &&
                  current.status !== "escalated")
              ) {
                return;
              }
              if (current.remindedTurn < current.turnCount) {
                const remindedAt = yield* nowIso;
                const reminderTarget = agentTarget(current.owner, current.ownerAgent);
                const sent = yield* deliverer
                  .deliver({
                    target: reminderTarget,
                    text: reminderPrompt(current),
                    request: `reminder:${current.id}:t${current.turnCount}:h${current.hopCount}`,
                    actor: HOST_ACTOR,
                    thread: current.id,
                    task: current.task,
                    project: current.project,
                    isReminder: true,
                  })
                  .pipe(Effect.result);
                if (Result.isSuccess(sent) && sent.success.delivered) {
                  const reminderHeld = sent.success.held === true;
                  yield* sql
                    .withTransaction(
                      Effect.gen(function* () {
                        const remSeq = yield* nextSeq;
                        yield* sql`
                          UPDATE collie_threads
                          SET reminded_turn = ${current.turnCount},
                              delivery_state = ${reminderHeld ? "queued" : current.deliveryState},
                              last_seq = ${remSeq},
                              updated_at = ${remindedAt}
                          WHERE id = ${current.id}
                        `;
                      }),
                    )
                    .pipe(Effect.orDie);
                }
                return;
              }

              const next = nextRungUp(current.ownerRung);
              if (next !== null) {
                yield* performEscalate(
                  current.id,
                  next,
                  `${current.owner} went idle twice without replying to turn ${current.turnCount}.`,
                  {
                    request: `idle-timeout:${current.id}:t${current.turnCount}:h${current.hopCount}`,
                    actor: HOST_ACTOR,
                  },
                  { allowFallback: true },
                ).pipe(Effect.ignore);
                return;
              }

              const timedOutAt = yield* nowIso;
              const timedOut = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const outSeq = yield* nextSeq;
                    const inserted = yield* sql<RawMessageRow>`
                      INSERT INTO collie_thread_messages (
                        seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                        to_target, body, request, decision, spec_revision, at
                      ) VALUES (
                        ${outSeq}, ${current.id}, ${current.turnCount}, ${"notify"},
                        ${HOST_ACTOR.origin}, ${HOST_ACTOR.name}, ${HOST_ACTOR.run}, ${HOST_ACTOR.agent},
                        ${current.requester.name},
                        ${`${current.owner} did not answer turn ${current.turnCount}; the Thread timed out.`},
                        ${`timed-out:${current.id}:t${current.turnCount}`}, ${null}, ${null}, ${timedOutAt}
                      )
                      RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                                to_target, body, request, decision, spec_revision, at
                    `;
                    yield* recordTaskRoomEvent(
                      current.task,
                      "thread_message",
                      current.id,
                      outSeq,
                      timedOutAt,
                    );
                    yield* sql`
                      UPDATE collie_threads
                      SET status = ${"timed_out"},
                          delivery_state = ${"timed_out"},
                          owner_agent = ${null},
                          waiting_run = ${null},
                          waiting_agent = ${null},
                          waiting_machine = ${null},
                          last_seq = ${outSeq},
                          updated_at = ${timedOutAt}
                      WHERE id = ${current.id}
                    `;
                    return toThreadMessage(inserted[0]!);
                  }),
                )
                .pipe(Effect.orDie);
              yield* published({
                _tag: "Message",
                thread: (yield* readThread(current.id)) ?? current,
                message: timedOut,
              });
              const wakeMachine = current.waitingMachine ?? current.requester.machine ?? null;
              if (current.waitingRun !== null) {
                yield* syncWaitControl(current.waitingRun, current.waitingAgent, wakeMachine);
              }
              const key = waiterKey(current.id, current.turnCount);
              const inlineWaiter = (yield* Ref.get(waiters)).get(key);
              if (inlineWaiter !== undefined) {
                yield* Deferred.succeed(inlineWaiter, { _tag: "timed_out" });
              } else {
                const wakeRun = current.waitingRun ?? current.requester.run;
                const wakeAgent = current.waitingAgent ?? current.requester.agent;
                if (wakeRun !== null) {
                  const target =
                    wakeAgent !== null ? `run:${wakeRun}:${wakeAgent}` : `run:${wakeRun}`;
                  yield* deliverer
                    .deliver({
                      target,
                      text: timeoutPrompt(current),
                      request: `timeout-wake:${current.id}:t${current.turnCount}`,
                      actor: HOST_ACTOR,
                      thread: current.id,
                      task: current.task,
                      project: current.project,
                      ...(wakeMachine !== null && { requesterMachine: wakeMachine }),
                    })
                    .pipe(Effect.ignore);
                }
              }
            }),
          );
        }
      });

      const threads = Effect.fn("Collaboration.threads")(function* (input: ThreadsInput) {
        const limit = Math.min(Math.max(1, input.limit ?? DEFAULT_THREADS_LIMIT), 200);
        const lastSeq = input.lastSeq ?? 0;
        const statuses = input.status ?? [];

        const rawThreads = yield* Effect.gen(function* () {
          if (input.thread !== undefined) {
            return yield* sql<RawThreadRow>`
                SELECT id, task, project, subject, status, delivery_state, owner,
                       owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                       requester_origin, requester_name, requester_run, requester_agent,
                       requester_machine, waiting_run, waiting_agent, waiting_machine, turn_count, hop_count, last_seq,
                       created_at, updated_at
                FROM collie_threads
                WHERE id = ${input.thread} AND last_seq > ${lastSeq}
                LIMIT 1
              `;
          }
          if (input.task !== undefined && statuses.length === 1) {
            return yield* sql<RawThreadRow>`
                SELECT id, task, project, subject, status, delivery_state, owner,
                       owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                       requester_origin, requester_name, requester_run, requester_agent,
                       requester_machine, waiting_run, waiting_agent, waiting_machine, turn_count, hop_count, last_seq,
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
                       owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                       requester_origin, requester_name, requester_run, requester_agent,
                       requester_machine, waiting_run, waiting_agent, waiting_machine, turn_count, hop_count, last_seq,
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
                       owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                       requester_origin, requester_name, requester_run, requester_agent,
                       requester_machine, waiting_run, waiting_agent, waiting_machine, turn_count, hop_count, last_seq,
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
                       owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                       requester_origin, requester_name, requester_run, requester_agent,
                       requester_machine, waiting_run, waiting_agent, waiting_machine, turn_count, hop_count, last_seq,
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
                     owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                     requester_origin, requester_name, requester_run, requester_agent,
                     requester_machine, waiting_run, waiting_agent, waiting_machine, turn_count, hop_count, last_seq,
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

      const notify = Effect.fn("Collaboration.notify")(function* (
        input: NotifyInput,
        ctx: NotifyContext,
      ) {
        const to = Str.trim(input.to);
        const message = Str.trim(input.message);
        if (to === "") {
          return yield* new ThreadInvalidInput({ reason: "`to` must not be empty." });
        }
        if (message === "") {
          return yield* new ThreadInvalidInput({ reason: "`message` must not be empty." });
        }
        const suppliedThread = input.thread === undefined ? null : Str.trim(input.thread);
        if (suppliedThread === "") {
          return yield* new ThreadInvalidInput({ reason: "`thread` must not be empty." });
        }
        const newId =
          suppliedThread === null ? (ctx.preferredThread ?? (yield* newThreadId)) : null;
        const actorMachine = ctx.actor.machine ?? null;
        const lockKey = suppliedThread ?? newId!;
        return yield* withThreadLock(
          lockKey,
          Effect.gen(function* () {
            const now = yield* nowIso;
            const recorded = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  if (suppliedThread === null) {
                    const existingReq = yield* sql<RawMessageRow>`
                      SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                             to_target, body, request, decision, spec_revision, at
                      FROM collie_thread_messages
                      WHERE request = ${ctx.request}
                        AND kind = 'notify'
                        AND from_origin = ${ctx.actor.origin}
                        AND from_name = ${ctx.actor.name}
                        AND from_run IS ${ctx.actor.run}
                        AND from_agent IS ${ctx.actor.agent}
                      LIMIT 1
                    `;
                    if (existingReq[0] !== undefined) {
                      const priorRow = existingReq[0];
                      const existingThread = yield* readThread(priorRow.thread);
                      if (existingThread !== null) {
                        const sameArgs = priorRow.to_target === to && priorRow.body === message;
                        if (!sameArgs) {
                          return {
                            _tag: "conflict" as const,
                            thread: existingThread.id,
                            reason: `Request ${ctx.request} was already used for notify with different arguments.`,
                          };
                        }
                        return {
                          _tag: "ok" as const,
                          duplicate: true,
                          opened: false,
                          thread: existingThread,
                          message: toThreadMessage(priorRow),
                        };
                      }
                    }
                    const threadId = newId!;
                    const seq = yield* nextSeq;
                    const task = input.task ?? null;
                    const project = input.project ?? null;
                    const subject = input.subject ?? null;
                    const rung = inferRung(to);
                    const inserted = yield* sql<RawMessageRow>`
                      INSERT INTO collie_thread_messages (
                        seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                        to_target, body, request, decision, spec_revision, at
                      ) VALUES (
                        ${seq}, ${threadId}, ${0}, ${"notify"},
                        ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                        ${to}, ${message}, ${ctx.request}, ${null}, ${null}, ${now}
                      )
                      RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                                to_target, body, request, decision, spec_revision, at
                    `;
                    const msg = toThreadMessage(inserted[0]!);
                    yield* recordTaskRoomEvent(task, "thread_message", threadId, msg.seq, now);
                    yield* sql`
                      INSERT INTO collie_threads (
                        id, task, project, subject, status, delivery_state, owner,
                        owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                        requester_origin, requester_name, requester_run, requester_agent,
                        requester_machine, waiting_run, waiting_agent, waiting_machine,
                        turn_count, hop_count, last_seq, created_at, updated_at
                      ) VALUES (
                        ${threadId}, ${task}, ${project}, ${subject}, ${"closed"}, ${"queued"},
                        ${to}, ${rung}, ${null}, ${0}, ${null}, ${null},
                        ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                        ${actorMachine}, ${null}, ${null}, ${null},
                        ${0}, ${0}, ${msg.seq}, ${now}, ${now}
                      )
                    `;
                    const thread = (yield* readThread(threadId))!;
                    return {
                      _tag: "ok" as const,
                      duplicate: false,
                      opened: true,
                      thread,
                      message: msg,
                    };
                  }

                  const existing = yield* readThread(suppliedThread);
                  if (existing === null) {
                    return { _tag: "not_found" as const, thread: suppliedThread };
                  }
                  const callerProject = Str.trim(input.project ?? "");
                  const existingProject = Str.trim(existing.project ?? "");
                  if (input.project !== undefined && existingProject !== callerProject) {
                    return {
                      _tag: "cross_project" as const,
                      fromProject: callerProject || "unsorted",
                      targetProject: existing.project || "unsorted",
                      target: to,
                      reason: `Cross-Project notification refused: Project "${callerProject || "unsorted"}" cannot notify Thread "${suppliedThread}" in Project "${existing.project || "unsorted"}".`,
                    };
                  }
                  const prior = yield* sql<RawMessageRow>`
                    SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                           to_target, body, request, decision, spec_revision, at
                    FROM collie_thread_messages
                    WHERE thread = ${suppliedThread} AND request = ${ctx.request}
                    LIMIT 1
                  `;
                  if (prior[0] !== undefined) {
                    const sameArgs =
                      prior[0].kind === "notify" &&
                      sameActor(prior[0], ctx.actor) &&
                      prior[0].to_target === to &&
                      prior[0].body === message;
                    if (!sameArgs) {
                      return {
                        _tag: "conflict" as const,
                        thread: suppliedThread,
                        reason: `Request ${ctx.request} was already used on thread ${suppliedThread} with different arguments.`,
                      };
                    }
                    return {
                      _tag: "ok" as const,
                      duplicate: true,
                      opened: false,
                      thread: existing,
                      message: toThreadMessage(prior[0]),
                    };
                  }
                  const seq = yield* nextSeq;
                  const inserted = yield* sql<RawMessageRow>`
                    INSERT INTO collie_thread_messages (
                      seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                      to_target, body, request, decision, spec_revision, at
                    ) VALUES (
                      ${seq}, ${suppliedThread}, ${existing.turnCount}, ${"notify"},
                      ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                      ${to}, ${message}, ${ctx.request}, ${null}, ${null}, ${now}
                    )
                    RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                              to_target, body, request, decision, spec_revision, at
                  `;
                  const msg = toThreadMessage(inserted[0]!);
                  yield* recordTaskRoomEvent(
                    existing.task,
                    "thread_message",
                    suppliedThread,
                    msg.seq,
                    now,
                  );
                  yield* sql`
                    UPDATE collie_threads
                    SET last_seq = ${msg.seq},
                        updated_at = ${now}
                    WHERE id = ${suppliedThread}
                  `;
                  const updated = (yield* readThread(suppliedThread))!;
                  return {
                    _tag: "ok" as const,
                    duplicate: false,
                    opened: false,
                    thread: updated,
                    message: msg,
                  };
                }),
              )
              .pipe(Effect.orDie);

            if (recorded._tag === "not_found") {
              return yield* new ThreadNotFound({ thread: recorded.thread });
            }
            if (recorded._tag === "cross_project") {
              return yield* new ThreadCrossProject({
                fromProject: recorded.fromProject,
                targetProject: recorded.targetProject,
                target: recorded.target,
                reason: recorded.reason,
              });
            }
            if (recorded._tag === "conflict") {
              return yield* new ThreadConflict({
                thread: recorded.thread,
                reason: recorded.reason,
              });
            }

            const event: ThreadEvent = recorded.opened
              ? { _tag: "Opened", thread: recorded.thread, message: recorded.message }
              : { _tag: "Message", thread: recorded.thread, message: recorded.message };
            if (!recorded.duplicate) {
              yield* published(event);
              yield* Queue.offer(notifyQueue, {
                target: to,
                thread: recorded.thread.id,
                seq: recorded.message.seq,
                message,
                request: ctx.request,
                actor: ctx.actor,
                task: recorded.thread.task,
                project: recorded.thread.project,
              });
            }

            const res: NotifyResult = {
              status: "notified",
              thread: recorded.thread.id,
              seq: recorded.message.seq,
              queued: !recorded.duplicate,
            };
            return res;
          }),
        );
      });

      const taskRoom = Effect.fn("Collaboration.taskRoom")(function* (input: TaskRoomInput) {
        const task = Str.trim(input.task);
        if (task === "") {
          return yield* new ThreadInvalidInput({ reason: "`task` must not be empty." });
        }
        const lastSeq = input.lastSeq ?? 0;
        const limit = Math.min(Math.max(1, input.limit ?? DEFAULT_TASK_ROOM_LIMIT), 500);
        const rawEvents = yield* sql<{
          readonly seq: number;
          readonly task: string;
          readonly kind: string;
          readonly ref_id: string;
          readonly ref_seq: number;
          readonly at: string;
        }>`
          SELECT seq, task, kind, ref_id, ref_seq, at
          FROM collie_task_room_events
          WHERE task = ${task} AND seq > ${lastSeq}
          ORDER BY seq ASC
          LIMIT ${limit}
        `.pipe(Effect.orDie);

        if (rawEvents.length === 0) {
          const empty: TaskRoomResult = { task, entries: [], lastSeq };
          return empty;
        }

        const threadIds = Arr.dedupe(
          Arr.filterMap(rawEvents, (e) =>
            e.kind === "thread_message" ? Result.succeed(e.ref_id) : Result.failVoid,
          ),
        );
        const messageSeqs = Arr.dedupe(
          Arr.filterMap(rawEvents, (e) =>
            e.kind === "thread_message" ? Result.succeed(e.ref_seq) : Result.failVoid,
          ),
        );
        const postSeqs = Arr.dedupe(
          Arr.filterMap(rawEvents, (e) =>
            e.kind === "decision" || e.kind === "run_milestone"
              ? Result.succeed(e.ref_seq)
              : Result.failVoid,
          ),
        );
        const specRevisions = Arr.dedupe(
          Arr.filterMap(rawEvents, (e) =>
            e.kind === "spec_revision" ? Result.succeed(e.ref_seq) : Result.failVoid,
          ),
        );

        const threadMap = new Map<string, ThreadRecord>();
        if (threadIds.length > 0) {
          const rows = yield* sql<RawThreadRow>`
            SELECT id, task, project, subject, status, delivery_state, owner,
                   owner_rung, owner_agent, reminded_turn, decision, grant_kind,
                   requester_origin, requester_name, requester_run, requester_agent,
                   requester_machine, waiting_run, waiting_agent, waiting_machine, turn_count, hop_count, last_seq,
                   created_at, updated_at
            FROM collie_threads
            WHERE id IN ${sql.in(threadIds)}
          `.pipe(Effect.orDie);
          for (const row of rows) {
            threadMap.set(row.id, toThreadRecord(row));
          }
        }

        const messageMap = new Map<number, ThreadMessage>();
        if (messageSeqs.length > 0) {
          const rows = yield* sql<RawMessageRow>`
            SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                   to_target, body, request, decision, spec_revision, at
            FROM collie_thread_messages
            WHERE seq IN ${sql.in(messageSeqs)}
          `.pipe(Effect.orDie);
          for (const row of rows) {
            messageMap.set(row.seq, toThreadMessage(row));
          }
        }

        const postMap = new Map<number, TaskPost>();
        if (postSeqs.length > 0) {
          const rows = yield* sql<{ readonly seq: number; readonly record: string }>`
            SELECT seq, record
            FROM collie_task_posts
            WHERE task = ${task} AND seq IN ${sql.in(postSeqs)}
          `.pipe(Effect.orDie);
          for (const row of rows) {
            const decoded = decodeTaskPost(row.record);
            if (Option.isSome(decoded)) {
              postMap.set(row.seq, decoded.value);
            }
          }
        }

        const specMap = new Map<number, TaskSpec>();
        if (specRevisions.length > 0) {
          const rows = yield* sql<{ readonly revision: number; readonly record: string }>`
            SELECT revision, record
            FROM collie_task_specs
            WHERE task = ${task} AND revision IN ${sql.in(specRevisions)}
          `.pipe(Effect.orDie);
          for (const row of rows) {
            const decoded = decodeTaskSpec(row.record);
            if (Option.isSome(decoded)) {
              specMap.set(row.revision, decoded.value);
            }
          }
        }

        const entries: Array<TaskRoomEntry> = [];
        let maxSeq = lastSeq;
        for (const event of rawEvents) {
          if (event.seq > maxSeq) {
            maxSeq = event.seq;
          }
          if (event.kind === "thread_message") {
            const thread = threadMap.get(event.ref_id);
            const message = messageMap.get(event.ref_seq);
            if (thread !== undefined && message !== undefined) {
              entries.push({
                _tag: "ThreadMessage",
                seq: event.seq,
                task: event.task,
                at: event.at,
                thread,
                message,
              });
            }
          } else if (event.kind === "decision") {
            const post = postMap.get(event.ref_seq);
            if (post !== undefined && post.kind === "decision") {
              entries.push({
                _tag: "Decision",
                seq: event.seq,
                task: event.task,
                at: event.at,
                id: post.id,
                text: post.text,
                actor: { by: post.actor.by, kind: post.actor.kind },
                about: [...post.about],
                thread: post.source?.ref ?? null,
              });
            }
          } else if (event.kind === "spec_revision") {
            const spec = specMap.get(event.ref_seq);
            if (spec !== undefined) {
              entries.push({
                _tag: "SpecRevision",
                seq: event.seq,
                task: event.task,
                at: event.at,
                revision: spec.revision,
                actor: spec.actor,
                rationale: spec.rationale,
                ticketCount: spec.tickets.length,
              });
            }
          } else if (event.kind === "run_milestone") {
            const post = postMap.get(event.ref_seq);
            if (post !== undefined && (post.kind === "run_started" || post.kind === "run_ended")) {
              entries.push({
                _tag: "RunMilestone",
                seq: event.seq,
                task: event.task,
                at: event.at,
                id: post.id,
                kind: post.kind,
                run: post.source?.run ?? null,
                text: post.text,
              });
            }
          }
        }

        const res: TaskRoomResult = { task, entries, lastSeq: maxSeq };
        return res;
      });

      const events = Stream.fromPubSub(bus);

      const taskRoomFeed = (input: TaskRoomInput) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const limit = Math.min(Math.max(1, input.limit ?? DEFAULT_TASK_ROOM_LIMIT), 500);
            const cursor = yield* Ref.make(input.lastSeq ?? 0);
            const read = Effect.gen(function* () {
              const entries: Array<TaskRoomEntry> = [];
              let page = yield* taskRoom({
                task: input.task,
                lastSeq: yield* Ref.get(cursor),
                limit,
              });
              entries.push(...page.entries);
              while (page.entries.length >= limit) {
                page = yield* taskRoom({ task: input.task, lastSeq: page.lastSeq, limit });
                entries.push(...page.entries);
              }
              yield* Ref.set(cursor, page.lastSeq);
              const delta: TaskRoomResult = { task: page.task, entries, lastSeq: page.lastSeq };
              return delta;
            });
            const reads =
              reactivity === undefined
                ? Stream.concat(
                    Stream.fromEffect(read),
                    Stream.mapEffect(
                      Stream.fromSubscription(yield* PubSub.subscribe(bus)),
                      () => read,
                    ),
                  )
                : reactivity.stream([THREADS, TASK_CONTEXT], read);
            return reads.pipe(
              Stream.zipWithIndex,
              Stream.filter(([delta, at]) => at === 0 || delta.entries.length > 0),
              Stream.map(([delta]) => delta),
            );
          }),
        );

      const letIn = (inquiries: ReadonlyArray<QueuedInquiry>) =>
        Effect.gen(function* () {
          const ids = Arr.dedupe(Arr.map(inquiries, (one) => one.thread));
          if (ids.length === 0) {
            return inquiries;
          }
          const at = yield* nowIso;
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const seq = yield* nextSeq;
                yield* sql`
                  UPDATE collie_threads
                  SET delivery_state = ${"delivered"},
                      last_seq = ${seq},
                      updated_at = ${at}
                  WHERE id IN ${sql.in(ids)} AND delivery_state = 'queued'
                `;
              }),
            )
            .pipe(Effect.orDie);
          if (reactivity !== undefined) {
            yield* reactivity.invalidate([THREADS]);
          }
          return inquiries;
        });

      const taskChatFocus = (task: string) =>
        inbox === undefined
          ? Stream.never
          : Stream.scoped(
              Stream.fromEffect(
                Effect.acquireRelease(inbox.focus(task, true), () =>
                  Effect.flatMap(inbox.focus(task, false), letIn),
                ).pipe(Effect.as(true)),
              ).pipe(Stream.concat(Stream.never)),
            );

      const taskChatFlush = (task: string) =>
        inbox === undefined ? Effect.succeed([]) : Effect.flatMap(inbox.flush(task), letIn);

      const activeDelegationRuns = Effect.map(SynchronizedRef.get(activeDelegations), (map) =>
        Arr.map([...map.values()], (one) => ({
          runId: one.runId,
          parentRunId: one.parentRunId,
        })),
      );

      const onRunSettled = Effect.fn("Collaboration.onRunSettled")(function* (
        runId: string,
        summary?: string | null,
      ) {
        const extracted = yield* SynchronizedRef.modify(activeDelegations, (map) => {
          const self = map.get(runId) ?? null;
          const descendants: Array<ActiveDelegation> = [];
          const frontier = new Set<string>([runId]);
          let grew = true;
          while (grew) {
            grew = false;
            for (const entry of map.values()) {
              if (
                entry.parentRunId !== null &&
                frontier.has(entry.parentRunId) &&
                !frontier.has(entry.runId)
              ) {
                frontier.add(entry.runId);
                descendants.push(entry);
                grew = true;
              }
            }
          }
          if (self === null && descendants.length === 0) {
            return [{ self, descendants }, map] as const;
          }
          const next = new Map(map);
          if (self !== null) {
            next.delete(self.runId);
          }
          for (const child of descendants) {
            next.delete(child.runId);
          }
          return [{ self, descendants }, next] as const;
        });

        if (
          extracted.self !== null &&
          summary !== undefined &&
          summary !== null &&
          Str.trim(summary) !== ""
        ) {
          const self = extracted.self;
          const now = yield* nowIso;
          const target =
            self.parentRunId !== null ? `run:${self.parentRunId}` : self.requester.name;
          const recorded = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const existing = yield* readThread(self.thread);
                if (existing === null) {
                  return null;
                }
                const seq = yield* nextSeq;
                const inserted = yield* sql<RawMessageRow>`
                  INSERT INTO collie_thread_messages (
                    seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                    to_target, body, request, decision, spec_revision, at
                  ) VALUES (
                    ${seq}, ${self.thread}, ${existing.turnCount}, ${"reply"},
                    ${"agent"}, ${self.runId}, ${self.runId}, ${null},
                    ${target}, ${Str.trim(summary)}, ${`helper-output:${self.runId}`}, ${null}, ${null}, ${now}
                  )
                  RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                            to_target, body, request, decision, spec_revision, at
                `;
                const msg = toThreadMessage(inserted[0]!);
                yield* recordTaskRoomEvent(
                  existing.task,
                  "thread_message",
                  self.thread,
                  msg.seq,
                  now,
                );
                yield* sql`
                  UPDATE collie_threads
                  SET status = ${"answered"},
                      delivery_state = ${"answered"},
                      owner_agent = ${null},
                      waiting_run = ${null},
                      waiting_agent = ${null},
                      waiting_machine = ${null},
                      last_seq = ${msg.seq},
                      updated_at = ${now}
                  WHERE id = ${self.thread}
                `;
                const updated = (yield* readThread(self.thread))!;
                return { thread: updated, message: msg };
              }),
            )
            .pipe(Effect.orDie);
          if (recorded !== null) {
            yield* published({
              _tag: "Settled",
              thread: recorded.thread,
              message: recorded.message,
            });
            if (self.parentRunId !== null) {
              const wakeTarget =
                self.requester.agent !== null
                  ? `run:${self.parentRunId}:${self.requester.agent}`
                  : `run:${self.parentRunId}`;
              yield* deliverer
                .deliver({
                  target: wakeTarget,
                  text: replyPrompt(recorded.thread, recorded.message),
                  request: `helper-output:${self.runId}:wake`,
                  actor: { origin: "agent", name: self.runId, run: self.runId, agent: null },
                  thread: self.thread,
                  task: self.task,
                  project: self.project,
                })
                .pipe(Effect.ignore);
            }
          }
        }

        if (extracted.self !== null) {
          yield* Scope.close(extracted.self.scope, Exit.void).pipe(Effect.ignore);
        }
        yield* Effect.forEach(
          extracted.descendants,
          (child) => Scope.close(child.scope, Exit.void).pipe(Effect.ignore),
          { discard: true },
        );
      });

      const delegate = Effect.fn("Collaboration.delegate")(function* (
        input: DelegateInput,
        ctx: DelegateContext,
      ) {
        const goal = Str.trim(input.goal);
        if (goal === "") {
          return yield* new ThreadInvalidInput({ reason: "goal must not be empty" });
        }
        const task = input.task === undefined ? "" : Str.trim(input.task);
        if (task === "") {
          return yield* new ThreadInvalidInput({
            reason:
              "collie_delegate requires a Task id (inferred from a Task Run or passed via task)",
          });
        }
        const mode: DelegationMode = input.mode ?? "read-only";
        const project = input.project === undefined ? "" : Str.trim(input.project);
        const model =
          input.model === undefined || Str.trim(input.model) === ""
            ? undefined
            : Str.trim(input.model);

        return yield* withTaskLock(
          task,
          Effect.gen(function* () {
            const current = yield* SynchronizedRef.get(activeDelegations);
            let callerDepth = 0;
            if (ctx.actor.run !== null) {
              const activeParent = current.get(ctx.actor.run);
              if (activeParent !== undefined) {
                callerDepth = activeParent.depth;
              } else if (hooks?.delegation?.parentChainDepth !== undefined) {
                callerDepth = yield* hooks.delegation.parentChainDepth(ctx.actor.run);
              }
            }
            const nextDepth = callerDepth + 1;

            const priorRows = yield* sql<RawMessageRow>`
              SELECT seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                     to_target, body, request, decision, spec_revision, at
              FROM collie_thread_messages
              WHERE request = ${ctx.request} AND request IS NOT NULL
              LIMIT 1
            `.pipe(Effect.orDie);
            const prior = priorRows[0];
            if (prior !== undefined) {
              if (prior.kind === "ask" && Str.startsWith("run:")(prior.to_target)) {
                const same =
                  sameActor(prior, ctx.actor) &&
                  prior.body === goal &&
                  (input.thread === undefined || prior.thread === input.thread);
                if (!same) {
                  return yield* new ThreadConflict({
                    thread: prior.thread,
                    reason: `Request ${ctx.request} was already used for a different delegation.`,
                  });
                }
                const runId = Str.slice(4)(prior.to_target);
                const existingEntry = current.get(runId);
                const resolvedMode = existingEntry?.mode ?? mode;
                const duplicateResult: DelegateResult = {
                  status: "delegated",
                  runId,
                  thread: prior.thread,
                  seq: prior.seq,
                  mode: resolvedMode,
                  depth: existingEntry?.depth ?? nextDepth,
                  ...(model !== undefined && { model }),
                  ...(resolvedMode === "isolated-worktree" &&
                    existingEntry !== undefined &&
                    existingEntry.worktreePath !== null && {
                      worktree: existingEntry.worktreePath,
                    }),
                };
                return duplicateResult;
              }
              if (prior.kind === "escalate" && prior.to_target === "human") {
                const suffix = ` Goal: ${goal}`;
                const same =
                  sameActor(prior, ctx.actor) &&
                  (input.thread === undefined || prior.thread === input.thread) &&
                  Str.endsWith(suffix)(prior.body);
                if (!same) {
                  return yield* new ThreadConflict({
                    thread: prior.thread,
                    reason: `Request ${ctx.request} was already used for a different delegation.`,
                  });
                }
                const duplicateEscalated: DelegateResult = {
                  status: "escalated",
                  thread: prior.thread,
                  seq: prior.seq,
                  waitingOn: "human",
                  depth: nextDepth,
                  limit: MAX_DELEGATION_DEPTH,
                  reason: Str.slice(0, prior.body.length - suffix.length)(prior.body),
                  ...(prior.decision !== null && { decision: prior.decision }),
                };
                return duplicateEscalated;
              }
              return yield* new ThreadConflict({
                thread: prior.thread,
                reason: `Request ${ctx.request} was already used on thread ${prior.thread}.`,
              });
            }

            if (nextDepth > MAX_DELEGATION_DEPTH) {
              const reason = `Delegation depth ${nextDepth} exceeds maxDepth (${MAX_DELEGATION_DEPTH}); escalating to human.`;
              const existing = input.thread === undefined ? null : yield* readThread(input.thread);
              if (input.thread !== undefined && existing === null) {
                return yield* new ThreadNotFound({ thread: input.thread });
              }
              const threadId = existing?.id ?? (yield* newThreadId);
              const history = existing === null ? [] : yield* readMessages(existing.id);
              const prompt =
                existing !== null
                  ? threadContextPrompt(existing, history, reason, goal)
                  : `[Collie Thread ${threadId}] Escalated: ${reason}\nDelegation goal: ${goal}`;
              const sent = yield* deliverer.deliver({
                target: "human",
                text: prompt,
                request: `${ctx.request}:depth-cap`,
                actor: ctx.actor,
                thread: threadId,
                turn: existing?.turnCount ?? 1,
                hopCount: Math.min((existing?.hopCount ?? 0) + 1, MAX_THREAD_HOPS),
                task,
                project: project || existing?.project || null,
                requesterRun: ctx.actor.run,
                requesterAgent: ctx.actor.agent,
              });
              const now = yield* nowIso;
              const nextDecision = sent.decision ?? null;
              const recorded = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const seq = yield* nextSeq;
                    const nextTurn = existing === null ? 1 : existing.turnCount;
                    const nextHop = Math.min((existing?.hopCount ?? 0) + 1, MAX_THREAD_HOPS);
                    if (existing === null) {
                      yield* sql`
                        INSERT INTO collie_threads (
                          id, task, project, subject, status, delivery_state, owner, owner_rung, owner_agent,
                          reminded_turn, decision, grant_kind,
                          requester_origin, requester_name, requester_run, requester_agent, requester_machine,
                          waiting_run, waiting_agent, waiting_machine,
                          turn_count, hop_count, last_seq, created_at, updated_at
                        ) VALUES (
                          ${threadId}, ${task}, ${project || null}, ${"Delegation depth limit"},
                          ${"waiting"}, ${"escalated"}, ${"human"}, ${"human"}, ${null},
                          ${0}, ${nextDecision}, ${null},
                          ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent}, ${ctx.actor.machine ?? null},
                          ${ctx.actor.run}, ${ctx.actor.agent}, ${ctx.actor.machine ?? null},
                          ${nextTurn}, ${nextHop}, ${seq}, ${now}, ${now}
                        )
                      `;
                    } else {
                      yield* sql`
                        UPDATE collie_threads
                        SET status = ${"waiting"},
                            delivery_state = ${"escalated"},
                            owner = ${"human"},
                            owner_rung = ${"human"},
                            owner_agent = ${null},
                            decision = ${nextDecision ?? existing.decision},
                            hop_count = ${nextHop},
                            last_seq = ${seq},
                            updated_at = ${now}
                        WHERE id = ${threadId}
                      `;
                    }
                    const inserted = yield* sql<RawMessageRow>`
                      INSERT INTO collie_thread_messages (
                        seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                        to_target, body, request, decision, spec_revision, at
                      ) VALUES (
                        ${seq}, ${threadId}, ${nextTurn}, ${"escalate"},
                        ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                        ${"human"}, ${`${reason} Goal: ${goal}`}, ${ctx.request},
                        ${nextDecision}, ${null}, ${now}
                      )
                      RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                                to_target, body, request, decision, spec_revision, at
                    `;
                    const msg = toThreadMessage(inserted[0]!);
                    yield* recordTaskRoomEvent(task, "thread_message", threadId, msg.seq, now);
                    const updated = (yield* readThread(threadId))!;
                    return { thread: updated, message: msg };
                  }),
                )
                .pipe(Effect.orDie);
              yield* published({
                _tag: existing === null ? "Opened" : "Message",
                thread: recorded.thread,
                message: recorded.message,
              });
              const escalated: DelegateResult = {
                status: "escalated",
                thread: threadId,
                seq: recorded.message.seq,
                waitingOn: "human",
                depth: nextDepth,
                limit: MAX_DELEGATION_DEPTH,
                reason,
                ...(nextDecision !== null && { decision: nextDecision }),
              };
              return escalated;
            }

            let activeInTask = 0;
            for (const entry of current.values()) {
              if (entry.task === task) {
                activeInTask += 1;
              }
            }
            if (activeInTask >= MAX_CONCURRENT_DELEGATIONS) {
              return yield* new DelegationConcurrencyLimit({
                task,
                active: activeInTask,
                limit: MAX_CONCURRENT_DELEGATIONS,
                reason: `Task "${task}" already has ${activeInTask} active helper delegations (maxConcurrent = ${MAX_CONCURRENT_DELEGATIONS}).`,
              });
            }

            const delegationHooks = hooks?.delegation;
            if (delegationHooks === undefined) {
              return yield* new ThreadTargetUnavailable({
                target: "helper",
                reason: "Delegation is not configured on this host.",
              });
            }

            const existingThread =
              input.thread === undefined ? null : yield* readThread(input.thread);
            if (input.thread !== undefined && existingThread === null) {
              return yield* new ThreadNotFound({ thread: input.thread });
            }
            if (
              existingThread !== null &&
              existingThread.project !== null &&
              project !== "" &&
              existingThread.project !== project
            ) {
              return yield* new ThreadCrossProject({
                fromProject: project,
                targetProject: existingThread.project,
                target: input.thread ?? "helper",
                reason: `Cross-Project delegation refused: Thread ${existingThread.id} belongs to Project "${existingThread.project}".`,
              });
            }
            const threadId = existingThread?.id ?? (yield* newThreadId);

            const helperScope = yield* Scope.make();
            const spawned = yield* delegationHooks
              .spawnHelper({
                request: ctx.request,
                goal,
                mode,
                ...(model !== undefined && { model }),
                thread: threadId,
                task,
                project: project || existingThread?.project || "",
                parentRunId: ctx.actor.run,
                actor: ctx.actor,
                depth: nextDepth,
              })
              .pipe(Effect.onError(() => Scope.close(helperScope, Exit.void).pipe(Effect.ignore)));

            yield* Scope.addFinalizer(helperScope, spawned.teardown);

            const now = yield* nowIso;
            const ownerTarget = `run:${spawned.runId}`;
            const recorded = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const seq = yield* nextSeq;
                  const nextTurn = existingThread === null ? 1 : existingThread.turnCount + 1;
                  if (existingThread === null) {
                    yield* sql`
                      INSERT INTO collie_threads (
                        id, task, project, subject, status, delivery_state, owner, owner_rung, owner_agent,
                        reminded_turn, decision, grant_kind,
                        requester_origin, requester_name, requester_run, requester_agent, requester_machine,
                        waiting_run, waiting_agent, waiting_machine,
                        turn_count, hop_count, last_seq, created_at, updated_at
                      ) VALUES (
                        ${threadId}, ${task}, ${project || null}, ${`Helper (${mode})`},
                        ${"waiting"}, ${"delivered"}, ${ownerTarget}, ${"peer"}, ${null},
                        ${0}, ${null}, ${null},
                        ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent}, ${ctx.actor.machine ?? null},
                        ${null}, ${null}, ${null},
                        ${nextTurn}, ${0}, ${seq}, ${now}, ${now}
                      )
                    `;
                  } else {
                    yield* sql`
                      UPDATE collie_threads
                      SET status = ${"waiting"},
                          delivery_state = ${"delivered"},
                          owner = ${ownerTarget},
                          owner_rung = ${"peer"},
                          owner_agent = ${null},
                          turn_count = ${nextTurn},
                          last_seq = ${seq},
                          updated_at = ${now}
                      WHERE id = ${threadId}
                    `;
                  }
                  const inserted = yield* sql<RawMessageRow>`
                    INSERT INTO collie_thread_messages (
                      seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                      to_target, body, request, decision, spec_revision, at
                    ) VALUES (
                      ${seq}, ${threadId}, ${nextTurn}, ${"ask"},
                      ${ctx.actor.origin}, ${ctx.actor.name}, ${ctx.actor.run}, ${ctx.actor.agent},
                      ${ownerTarget}, ${goal}, ${ctx.request}, ${null}, ${null}, ${now}
                    )
                    RETURNING seq, thread, turn, kind, from_origin, from_name, from_run, from_agent,
                              to_target, body, request, decision, spec_revision, at
                  `;
                  const msg = toThreadMessage(inserted[0]!);
                  yield* recordTaskRoomEvent(task, "thread_message", threadId, msg.seq, now);
                  const updated = (yield* readThread(threadId))!;
                  return { thread: updated, message: msg };
                }),
              )
              .pipe(Effect.orDie);

            const activeEntry: ActiveDelegation = {
              runId: spawned.runId,
              parentRunId: ctx.actor.run,
              task,
              project: project || existingThread?.project || "",
              thread: threadId,
              delegationTurn: recorded.message.turn,
              mode,
              depth: nextDepth,
              requester: ctx.actor,
              worktreePath: spawned.worktreePath,
              scope: helperScope,
            };
            yield* SynchronizedRef.update(activeDelegations, (map) => {
              const next = new Map(map);
              next.set(spawned.runId, activeEntry);
              return next;
            });

            yield* published({
              _tag: existingThread === null ? "Opened" : "Message",
              thread: recorded.thread,
              message: recorded.message,
            });

            const result: DelegateResult = {
              status: "delegated",
              runId: spawned.runId,
              thread: threadId,
              seq: recorded.message.seq,
              mode,
              depth: nextDepth,
              ...(model !== undefined && { model }),
              ...(mode === "isolated-worktree" &&
                spawned.worktreePath !== null && { worktree: spawned.worktreePath }),
            };
            return result;
          }),
        );
      });

      return Collaboration.of({
        ask,
        reply,
        escalate,
        notify,
        delegate,
        onRunSettled,
        activeDelegationRuns,
        flushNotifications,
        threads,
        taskRoom,
        taskRoomFeed,
        taskChatFocus,
        taskChatFlush,
        onAgentIdle,
        events,
      });
    }),
  );
