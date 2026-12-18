import * as Arr from "effect/Array";
import {
  Deferred,
  Effect,
  Equal,
  Exit,
  Result,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import { BoardMessage } from "./board-model";
import { Foreground } from "./foreground";
import { boardDiff } from "./board-stream";
import type { Board, BoardHead } from "./board-stream";
import { stringifyJson } from "./json";
import { singleFlightCache } from "./single-flight";

export const Wired = Schema.Struct({ wire: Schema.String });
export type Wired = typeof Wired.Type;

const encoded = Schema.encodeResult(Schema.fromJsonString(BoardMessage));
export const encodeBoardMessage = (message: BoardMessage) => Result.getOrThrow(encoded(message));

export const wiredChunk = (requestId: string | number, values: ReadonlyArray<Wired>) =>
  `{"_tag":"Chunk","requestId":${stringifyJson(requestId)},"values":[${Arr.join(
    Arr.map(values, (one) => one.wire),
    ",",
  )}]}\n`;

const encoderOf =
  <S extends Schema.Top & Schema.Codec<S["Type"], unknown>>(schema: S) =>
  (value: S["Type"]) =>
    Result.getOrThrow(Schema.encodeResult(Schema.fromJsonString(schema))(value));

const keep = <V>(kept: Map<string, V>, capacity: number, key: string, value: V) => {
  kept.delete(key);
  kept.set(key, value);
  if (kept.size > capacity) {
    kept.delete(kept.keys().next().value!);
  }
};

export const keptByRevision = <S extends Schema.Top & Schema.Codec<S["Type"], unknown>>(
  schema: S,
  capacity: number,
  encode: (value: S["Type"]) => string = encoderOf(schema),
) => {
  const cache = singleFlightCache<{ readonly revision: string; readonly wired: Wired }, void>({
    capacity,
  });
  const active = new Map<string, { readonly revision: string; waiters: number }>();
  const reused: <E, R>(
    key: string,
    revision: string | null,
    reply: Effect.Effect<S["Type"], E, R>,
  ) => Effect.Effect<Wired, E, R> = <E, R>(
    key: string,
    revision: string | null,
    reply: Effect.Effect<S["Type"], E, R>,
  ) =>
    Effect.suspend(() => {
      const encoded = Effect.map(reply, (value) => {
        const wired: Wired = { wire: encode(value) };
        return wired;
      });
      if (revision === null) {
        return encoded;
      }
      const existing = active.get(key);
      if (existing !== undefined && existing.revision !== revision) {
        cache.delete(key);
        active.delete(key);
      }
      const slot = active.get(key) ?? { revision, waiters: 0 };
      slot.waiters += 1;
      active.set(key, slot);
      let failed: { readonly has: true; readonly error: E } | { readonly has: false } = {
        has: false,
      };
      const compute = Effect.map(encoded, (wired) => ({ revision, wired })).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            failed = { has: true, error };
          }).pipe(Effect.andThen(Effect.fail(undefined))),
        ),
      );
      return cache
        .get(key, compute, { isValid: (cached) => Effect.succeed(cached.revision === revision) })
        .pipe(
          Effect.map((entry) => entry.wired),
          Effect.ensuring(
            Effect.sync(() => {
              slot.waiters -= 1;
              if (slot.waiters === 0 && active.get(key) === slot) {
                active.delete(key);
              }
            }),
          ),
          Effect.catch(() =>
            failed.has ? Effect.fail(failed.error) : reused(key, revision, reply),
          ),
        );
    });
  return reused;
};

export const keptWhileSame = <S extends Schema.Top & Schema.Codec<S["Type"], unknown>>(
  schema: S,
  capacity: number,
  encode: (value: S["Type"]) => string = encoderOf(schema),
) => {
  const kept = new Map<string, { readonly value: S["Type"]; readonly wired: Wired }>();
  return (key: string, value: S["Type"]) => {
    const held = kept.get(key);
    if (held !== undefined && Equal.equals(held.value, value)) {
      return held.wired;
    }
    const wired: Wired = { wire: encode(value) };
    keep(kept, capacity, key, { value, wired });
    return wired;
  };
};

export const wiredExit = (requestId: string | number, wire: string) =>
  `{"_tag":"Exit","requestId":${stringifyJson(requestId)},"exit":{"_tag":"Success","value":${wire}}}\n`;

interface Publication {
  readonly wire: string;
  readonly bytes: number;
}

interface Outbox {
  pending: Array<Publication>;
  bytes: number;
  behind: boolean;
  wake: Deferred.Deferred<void> | null;
}

export const publishBoard = <R>(options: {
  readonly head: Effect.Effect<BoardHead, never, R>;
  readonly boards: Stream.Stream<{ readonly covers: number; readonly board: Board }>;
  readonly noted: () => number;
  readonly bound: number;
  readonly encode?: (message: BoardMessage) => string;
  readonly prepare?: (board: Board) => Effect.Effect<Board>;
}) =>
  Effect.gen(function* () {
    const encode = options.encode ?? encodeBoardMessage;
    const publication = (message: BoardMessage) => {
      const wire = encode(message);
      const returned: Publication = { wire, bytes: Buffer.byteLength(wire) };
      return returned;
    };
    const diff = boardDiff();
    const prepare = options.prepare ?? Effect.succeed;
    type Built = { readonly covers: number; readonly board: Board };
    let latest: Built | null = null;
    let current: {
      readonly covers: number;
      readonly board: Board;
      readonly seq: number;
      readonly from: Built;
    } | null = null;
    let snapshot: { readonly key: string; readonly publication: Publication } | null = null;
    const outboxes = new Set<Outbox>();
    const moved = yield* SubscriptionRef.make(0);
    const ring = (box: Outbox) => {
      const wake = box.wake;
      box.wake = null;
      if (wake !== null) {
        Deferred.doneUnsafe(wake, Exit.void);
      }
    };
    const deliver = (one: Publication) => {
      for (const box of outboxes) {
        if (box.behind) {
          continue;
        }
        if (box.bytes + one.bytes > options.bound) {
          box.pending = [];
          box.bytes = 0;
          box.behind = true;
        } else {
          box.pending.push(one);
          box.bytes += one.bytes;
        }
      }
    };
    const preparing = yield* Semaphore.make(1);
    const caughtUp = preparing.withPermits(1)(
      Effect.suspend(() => {
        const from = latest!;
        if (current?.from === from) {
          return Effect.void;
        }
        return Effect.map(prepare(from.board), (board) => {
          const { seq, changes } = diff(board);
          current = { covers: from.covers, board, seq, from };
          if (outboxes.size > 0) {
            for (const message of changes ?? []) {
              deliver(publication(message));
            }
            // WARNING: a reader woken mid-build would be resynced before the rest of that build reaches it.
            outboxes.forEach(ring);
          }
        });
      }),
    );
    yield* options.boards.pipe(
      Stream.runForEach((built) =>
        Effect.suspend(() => {
          latest = built;
          return Effect.andThen(
            outboxes.size > 0 ? caughtUp : Effect.void,
            SubscriptionRef.update(moved, (n) => n + 1),
          );
        }),
      ),
      Effect.forkScoped,
    );
    const snapshotOf = (head: BoardHead) => {
      const { board, seq } = current!;
      const key = `${seq}:${stringifyJson(head)}`;
      if (snapshot?.key !== key) {
        snapshot = {
          key,
          publication: publication(
            board.suggestions === undefined
              ? { _tag: "Snapshot", ...head, projects: board.projects, tasks: board.tasks, seq }
              : {
                  _tag: "Snapshot",
                  ...head,
                  projects: board.projects,
                  suggestions: board.suggestions,
                  tasks: board.tasks,
                  seq,
                },
          ),
        };
      }
      return snapshot.publication;
    };
    const waiting = <A, E, Q>(effect: Effect.Effect<A, E, Q>) =>
      Effect.flatMap(Foreground, ({ wait }) => wait(effect));
    const subscribe = Stream.unwrap(
      Effect.gen(function* () {
        if (latest === null) {
          yield* SubscriptionRef.changes(moved).pipe(
            Stream.filter(() => latest !== null),
            Stream.runHead,
            waiting,
          );
        }
        const head = current === null ? null : yield* options.head;
        const box: Outbox = { pending: [], bytes: 0, behind: current === null, wake: null };
        outboxes.add(box);
        const last = head === null ? [] : [snapshotOf(head)];
        const next = Effect.gen(function* () {
          for (;;) {
            if (box.behind) {
              yield* waiting(caughtUp);
              const head = yield* options.head;
              box.behind = false;
              box.pending = [];
              box.bytes = 0;
              return snapshotOf(head);
            }
            const one = box.pending.shift();
            if (one !== undefined) {
              box.bytes -= one.bytes;
              return one;
            }
            if (current?.from !== latest) {
              yield* waiting(caughtUp);
              continue;
            }
            const wake = Deferred.makeUnsafe<void>();
            box.wake = wake;
            yield* waiting(Deferred.await(wake));
          }
        });
        return Stream.concat(Stream.fromIterable(last), Stream.fromEffectRepeat(next)).pipe(
          Stream.map((one) => ({ wire: one.wire })),
          Stream.ensuring(Effect.sync(() => outboxes.delete(box))),
        );
      }),
    );
    const fresh = Effect.gen(function* () {
      const since = options.noted();
      yield* SubscriptionRef.changes(moved).pipe(
        Stream.filter(() => latest !== null && latest.covers >= since),
        Stream.runHead,
        waiting,
      );
      yield* waiting(caughtUp);
      const wired: Wired = { wire: snapshotOf(yield* options.head).wire };
      return wired;
    });
    return { subscribe, fresh };
  });
