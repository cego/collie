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
  const kept = new Map<string, { readonly revision: string; readonly wired: Wired }>();
  const reading = new Map<
    string,
    { readonly revision: string; readonly wired: Deferred.Deferred<Wired, void> }
  >();
  const reused: <E, R>(
    key: string,
    revision: string | null,
    reply: Effect.Effect<S["Type"], E, R>,
  ) => Effect.Effect<Wired, E, R> = (key, revision, reply) =>
    Effect.suspend(() => {
      const encoded = Effect.map(reply, (value) => {
        const wired: Wired = { wire: encode(value) };
        return wired;
      });
      if (revision === null) {
        return encoded;
      }
      const held = kept.get(key);
      if (held?.revision === revision) {
        return Effect.succeed(held.wired);
      }
      const pending = reading.get(key);
      if (pending?.revision === revision) {
        return Deferred.await(pending.wired).pipe(
          Effect.catchCause(() => reused(key, revision, reply)),
        );
      }
      const wired = Deferred.makeUnsafe<Wired, void>();
      reading.set(key, { revision, wired });
      return encoded.pipe(
        Effect.onExit((exit) => {
          const current = reading.get(key)?.wired === wired;
          if (current) {
            reading.delete(key);
          }
          if (Exit.isSuccess(exit)) {
            if (current) {
              keep(kept, capacity, key, { revision, wired: exit.value });
            }
            return Deferred.succeed(wired, exit.value);
          }
          return Deferred.fail(wired, undefined);
        }),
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
    let inFlight = false;
    const caughtUp = preparing.withPermits(1)(
      Effect.suspend(() => {
        const from = latest!;
        if (current?.from === from) {
          return Effect.void;
        }
        inFlight = true;
        return prepare(from.board).pipe(
          Effect.map((board) => {
            const { seq, changes } = diff(board);
            current = { covers: from.covers, board, seq, from };
            if (outboxes.size > 0) {
              for (const message of changes ?? []) {
                deliver(publication(message));
              }
              // WARNING: a reader woken mid-build would be resynced before the rest of that build reaches it.
              outboxes.forEach(ring);
            }
          }),
          Effect.ensuring(
            Effect.sync(() => {
              inFlight = false;
            }),
          ),
        );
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
        const isStale = () => current === null || (!inFlight && current.from !== latest);
        const head = isStale() ? null : yield* options.head;
        const stale = head === null || isStale();
        const box: Outbox = { pending: [], bytes: 0, behind: stale, wake: null };
        outboxes.add(box);
        const last = stale ? [] : [snapshotOf(head)];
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
