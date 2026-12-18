import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { Effect, FileSystem, Random, Schema, Semaphore, flow, Result } from "effect";
import { FrontDoor, RequestConflict, Where } from "./board-model";
import { voiceOf } from "./proposals";
import type { Voice } from "./proposals";
import {
  appendJournal,
  appendRunJournal,
  lastRunJournal,
  readJournal,
  readRunJournal,
  runJournal,
} from "./journal";
import { parentOf, runOfDir } from "./run-records";
import { nowIso } from "./time";

export const ScheduledBy = Schema.Struct({ name: Schema.String, occurrence: Schema.String });
export type ScheduledBy = typeof ScheduledBy.Type;

export const AuditLine = Schema.Struct({
  at: Schema.String,
  requested: Schema.optionalKey(Schema.String),
  operation: Schema.String,
  request: Schema.String,
  actor: Schema.Struct({
    origin: FrontDoor,
    requestId: Schema.String,
    from: Schema.optionalKey(Where),
    conversation: Schema.optionalKey(Schema.String),
    said: Schema.optionalKey(Schema.String),
    attachments: Schema.optionalKey(Schema.Array(Schema.String)),
    schedule: Schema.optionalKey(ScheduledBy),
    project: Schema.optionalKey(Schema.Struct({ installation: Schema.String, id: Schema.String })),
  }),
  reason: Schema.optionalKey(Schema.String),
  asked: Schema.optionalKey(Schema.Json),
  result: Schema.Json,
  // WARNING: a request that has not finished with its answer keeps it, so a retry asks only what is left.
  unfinal: Schema.optionalKey(Schema.Boolean),
});
export type AuditLine = typeof AuditLine.Type;

const STARTED_FROM: Partial<Record<FrontDoor, string>> = {
  chat: "chat",
  desktop: "Desktop",
  board: "the board",
  cli: "the CLI",
  "cli-tty": "the CLI",
};

export const startedBy = (
  lines: ReadonlyArray<AuditLine>,
  run: { readonly id: string; readonly parent: string | null },
) => {
  const actor = Option.getOrUndefined(
    Arr.findFirst(lines, (line) => line.operation === "start"),
  )?.actor;
  if (actor?.schedule !== undefined) {
    return `Started by schedule \`${actor.schedule.name}\` for ${actor.schedule.occurrence}`;
  }
  const door = actor === undefined ? undefined : STARTED_FROM[actor.origin];
  if (door !== undefined) {
    return `Started from ${door}`;
  }
  if (run.parent === null) {
    return undefined;
  }
  const invocation = pipe_(run.id, Str.startsWith(`${run.parent}.`))
    ? pipe_(run.id, Str.slice(run.parent.length + 1))
    : run.id;
  return `Started by ${run.parent} as ${invocation}`;
};

export const askerKey = (who: {
  readonly origin: FrontDoor;
  readonly from?: Where | undefined;
  readonly project?: { readonly installation: string; readonly id: string } | undefined;
}) =>
  who.project !== undefined
    ? `manager:${who.project.installation}/${who.project.id}`
    : who.from?.agent !== undefined
      ? `agent:${who.from.agent}`
      : who.origin === "agent"
        ? "agent"
        : "human";

export const whoActed = (actor: AuditLine["actor"]) =>
  actor.from?.agent ?? STARTED_FROM[actor.origin] ?? actor.origin;

const AuditJson = Schema.fromJsonString(AuditLine);
const sameJson = Schema.toEquivalence(Schema.Json);
export const AUDIT_FILE = "operations.jsonl";
const fileOf = (runDir: string) => `${runDir}/${AUDIT_FILE}`;

const ofRun = (dir: string) => runOfDir(parentOf(dir)) === "runs";

export const readAudit = Effect.fn("Audit.read")(function* (dir: string) {
  if (ofRun(dir)) {
    return yield* readRunJournal(runJournal(dir, AUDIT_FILE), AuditJson);
  }
  return yield* readJournal(fileOf(dir), AuditJson);
});

export const lastAudit = Effect.fn("Audit.last")(function* (
  dir: string,
  operations: ReadonlyArray<string> | null,
) {
  if (ofRun(dir)) {
    return yield* lastRunJournal(runJournal(dir, AUDIT_FILE), AuditJson, operations);
  }
  return Arr.findLast(
    yield* readJournal(fileOf(dir), AuditJson),
    (line) => operations === null || operations.includes(line.operation),
  );
});

interface TrailLock {
  readonly gate: Semaphore.Semaphore;
  users: number;
}

const AUDIT_LINE_CACHE_MAX = 512;
const trailLocks = new Map<string, TrailLock>();
const knownLineCounts = new Map<string, { readonly stamp: string; readonly lines: number }>();
let nextTmp = 0;

const setKnownLines = (key: string, stamp: string, lines: number) => {
  if (knownLineCounts.has(key)) {
    knownLineCounts.delete(key);
  } else if (knownLineCounts.size >= AUDIT_LINE_CACHE_MAX) {
    const oldest = knownLineCounts.keys().next().value;
    if (oldest !== undefined) {
      knownLineCounts.delete(oldest);
    }
  }
  knownLineCounts.set(key, { stamp, lines });
};

const fileStatStamp = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.stat(file).pipe(
      Effect.map(
        (info) =>
          `${Option.getOrUndefined(info.ino)}:${info.size}:${Option.getOrUndefined(Option.map(info.mtime, (at) => at.getTime()))}`,
      ),
      Effect.orElseSucceed(() => null),
    );
  });

const lockKeyOf = (file: string) =>
  Arr.join(
    Arr.filter(Str.split(file, "/"), (segment, index) => index === 0 || segment !== ""),
    "/",
  );

const withTrailLock =
  (file: string) =>
  <A, E, R>(body: (entry: TrailLock) => Effect.Effect<A, E, R>) => {
    const key = lockKeyOf(file);
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        let entry = trailLocks.get(key);
        if (entry === undefined) {
          entry = { gate: Semaphore.makeUnsafe(1), users: 0 };
          trailLocks.set(key, entry);
        }
        entry.users++;
        return entry;
      }),
      (entry) => entry.gate.withPermits(1)(body(entry)),
      (entry) =>
        Effect.sync(() => {
          if (--entry.users === 0) {
            trailLocks.delete(key);
          }
        }),
    );
  };

export const trimAudit = Effect.fn("Audit.trim")(function* (runDir: string, keep: number) {
  const file = fileOf(runDir);
  const key = lockKeyOf(file);
  yield* withTrailLock(file)(() =>
    Effect.gen(function* () {
      const bound = Math.max(0, keep);
      const beforeStamp = yield* fileStatStamp(file);
      if (beforeStamp !== null) {
        const known = knownLineCounts.get(key);
        if (known !== undefined && known.stamp === beforeStamp && known.lines <= bound) {
          knownLineCounts.delete(key);
          knownLineCounts.set(key, known);
          return;
        }
      } else {
        knownLineCounts.delete(key);
      }
      const lines = yield* readAudit(runDir);
      if (lines.length <= bound) {
        const afterStamp = yield* fileStatStamp(file);
        if (afterStamp !== null && afterStamp === beforeStamp) {
          setKnownLines(key, afterStamp, lines.length);
        } else {
          knownLineCounts.delete(key);
        }
        return;
      }
      const fs = yield* FileSystem.FileSystem;
      const encode = flow(Schema.encodeResult(AuditJson), Result.getOrThrow);
      const kept = bound === 0 ? [] : Arr.takeRight(lines, bound);
      const tmp = `${file}.${process.pid}.${++nextTmp}.${yield* Random.nextInt}.tmp`;
      let renamed = false;
      yield* fs
        .writeFileString(
          tmp,
          Arr.join(
            Arr.map(kept, (line) => `${encode(line)}\n`),
            "",
          ),
        )
        .pipe(
          Effect.andThen(fs.rename(tmp, file)),
          Effect.andThen(
            Effect.gen(function* () {
              renamed = true;
              const afterStamp = yield* fileStatStamp(file);
              if (afterStamp !== null) {
                setKnownLines(key, afterStamp, kept.length);
              } else {
                knownLineCounts.delete(key);
              }
            }),
          ),
          Effect.onError(() =>
            Effect.sync(() => {
              knownLineCounts.delete(key);
            }),
          ),
          Effect.ensuring(
            Effect.suspend(() =>
              renamed ? Effect.void : fs.remove(tmp, { force: true }).pipe(Effect.ignore),
            ),
          ),
        );
    }),
  );
});

export const actorOf = (
  who: Voice & {
    readonly origin: FrontDoor;
    readonly from?: Where | undefined;
    readonly schedule?: ScheduledBy | undefined;
  },
  request: string,
) => {
  const voiced = { origin: who.origin, requestId: request, ...voiceOf(who) };
  const spoken = who.schedule === undefined ? voiced : { ...voiced, schedule: who.schedule };
  return who.from === undefined ? spoken : { ...spoken, from: who.from };
};

export const recordAudit = Effect.fn("Audit.record")(function* <A, I extends Schema.Json>(
  runDir: string,
  line: Voice & {
    readonly operation: string;
    readonly request: string;
    readonly origin: FrontDoor;
    readonly from?: Where | undefined;
    readonly schedule?: ScheduledBy | undefined;
    readonly reason?: string | undefined;
    readonly why?: string | undefined;
    readonly asked?: Schema.Json | undefined;
    readonly result: Schema.Codec<A, I>;
    readonly value: A;
    readonly requested?: string | undefined;
    readonly unfinal?: boolean | undefined;
  },
) {
  const written: AuditLine = {
    at: yield* nowIso,
    operation: line.operation,
    request: line.request,
    actor: actorOf(line, line.request),
    result: yield* Schema.encodeEffect(line.result)(line.value).pipe(Effect.orDie),
  };
  let full = written;
  const reason = line.reason ?? line.why;
  if (reason !== undefined && reason !== "") {
    full = { ...full, reason };
  }
  if (line.asked !== undefined) {
    full = { ...full, asked: line.asked };
  }
  if (line.requested !== undefined) {
    full = { ...full, requested: line.requested };
  }
  if (line.unfinal === true) {
    full = { ...full, unfinal: true };
  }
  if (ofRun(runDir)) {
    yield* appendRunJournal(runJournal(runDir, AUDIT_FILE), AuditJson, full);
  } else {
    const file = fileOf(runDir);
    const key = lockKeyOf(file);
    yield* withTrailLock(file)(() =>
      Effect.gen(function* () {
        const beforeStamp = yield* fileStatStamp(file);
        const known = knownLineCounts.get(key);
        const prevLines =
          beforeStamp === null
            ? 0
            : known !== undefined && known.stamp === beforeStamp
              ? known.lines
              : undefined;
        yield* appendJournal(file, AuditJson, full).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              knownLineCounts.delete(key);
            }),
          ),
        );
        const afterStamp = yield* fileStatStamp(file);
        if (prevLines !== undefined && afterStamp !== null) {
          setKnownLines(key, afterStamp, prevLines + 1);
        } else {
          knownLineCounts.delete(key);
        }
      }),
    );
  }
});

const recorded = Effect.fn("Audit.recorded")(function* <A, I extends Schema.Json, E, R>(
  runDir: string,
  line: Voice & {
    readonly operation: string;
    readonly request: string;
    readonly origin: FrontDoor;
    readonly from?: Where | undefined;
    readonly schedule?: ScheduledBy | undefined;
    readonly reason?: string | undefined;
    readonly why?: string | undefined;
    readonly asked?: Schema.Json | undefined;
    readonly result: Schema.Codec<A, I>;
    // WARNING: an answer that is not final is kept only for a line that says how to carry on with it.
    readonly settles?: (value: A) => boolean | undefined;
    readonly more?: ((kept: A) => Effect.Effect<A, E, R>) | undefined;
  },
  act: Effect.Effect<A, E, R>,
) {
  const prior = Option.getOrUndefined(
    Arr.findLast(yield* readAudit(runDir), (one) => one.request === line.request),
  );
  const requested = yield* nowIso;
  let value: A;
  if (prior !== undefined) {
    if (prior.operation !== line.operation) {
      return yield* new RequestConflict({
        request: line.request,
        reason: `request "${line.request}" was already ${prior.operation}, not ${line.operation}`,
      });
    }
    if (askerKey(prior.actor) !== askerKey(line)) {
      return yield* new RequestConflict({
        request: line.request,
        reason: `request "${line.request}" was already used by ${whoActed(prior.actor)}, so it cannot be asked again by another`,
      });
    }
    if (prior.asked !== undefined && !sameJson(prior.asked, line.asked ?? null)) {
      return yield* new RequestConflict({
        request: line.request,
        reason: `request "${line.request}" already asked ${line.operation} for something else`,
      });
    }
    const kept = yield* Schema.decodeUnknownEffect(line.result)(prior.result).pipe(Effect.orDie);
    if (prior.unfinal !== true || line.more === undefined) {
      return kept;
    }
    value = yield* line.more(kept);
  } else {
    value = yield* act;
  }
  const settled = line.settles === undefined || line.settles(value);
  if (!settled && line.more === undefined) {
    return value;
  }
  yield* recordAudit(runDir, { ...line, value, requested, unfinal: !settled }).pipe(Effect.orDie);
  return value;
});

// WARNING: only the host acts on a request, so a claim held in this process keeps out every copy, and leaves no file behind.
const claims = new Map<string, { readonly claim: Semaphore.Semaphore; holders: number }>();

// WARNING: the claim is taken before the audit is read, so copies of one request arriving together act once.
export const once = Effect.fn("Audit.once")(function* <A, I extends Schema.Json, E, R>(
  runDir: string,
  line: Voice & {
    readonly operation: string;
    readonly request: string;
    readonly origin: FrontDoor;
    readonly from?: Where | undefined;
    readonly schedule?: ScheduledBy | undefined;
    readonly reason?: string | undefined;
    readonly why?: string | undefined;
    readonly asked?: Schema.Json | undefined;
    readonly result: Schema.Codec<A, I>;
    readonly settles?: (value: A) => boolean | undefined;
    readonly more?: ((kept: A) => Effect.Effect<A, E, R>) | undefined;
  },
  act: Effect.Effect<A, E, R>,
) {
  const key = `${runDir}\n${line.request}`;
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const held = claims.get(key) ?? { claim: Semaphore.makeUnsafe(1), holders: 0 };
      held.holders++;
      claims.set(key, held);
      return held;
    }),
    (held) => held.claim.withPermits(1)(Effect.suspend(() => recorded(runDir, line, act))),
    (held) =>
      Effect.sync(() => {
        held.holders--;
        if (held.holders === 0) {
          claims.delete(key);
        }
      }),
  );
});
