import * as Arr from "effect/Array";
import { Cause, Clock, Effect, Option, PubSub, Stream, SubscriptionRef } from "effect";
import type {
  BoardMessage,
  BoardSnapshot,
  ProjectSuggestion,
  ProjectView,
  TaskView,
} from "./board-model";
import { recordMarks } from "./record-marks";
import { Foreground } from "./foreground";
import { stringifyJson } from "./json";

const SLOW_BUILD_MS = 2000;

const MAX_REST_MS = 5000;

// WARNING: a reader reads its own writes: its board covers every change seen before it was read.
export const shareBoard = <A, E, R, R2>(options: {
  readonly build: Effect.Effect<A, E, R>;
  readonly changed: Stream.Stream<unknown, never, R2>;
  readonly refresh?: Stream.Stream<unknown, never, R2>;
  // WARNING: counted as a write lands; `changed` counts it only once its stream is scheduled, maybe after the writer was answered.
  readonly written?: () => number;
  readonly due?: Effect.Effect<number>;
}) =>
  Effect.gen(function* () {
    const mark = yield* recordMarks;
    let seen = 0;
    const noted = () => seen + (options.written?.() ?? 0);
    const latest = yield* SubscriptionRef.make(
      Option.none<{ readonly covers: number; readonly board: A }>(),
    );
    let rest = 0;
    const timed = Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis;
      const built = yield* options.build;
      const took = (yield* Clock.currentTimeMillis) - started;
      if (mark !== null) {
        yield* mark("board:built", String(took));
      }
      if (took > SLOW_BUILD_MS) {
        yield* Effect.logWarning(`the board took ${took} ms to build`);
      }
      rest = Math.min(took, MAX_REST_MS);
      return built;
    });
    const changes = options.changed.pipe(Stream.map(() => ++seen));
    const due = yield* PubSub.sliding<void>(1);
    const rearmed = yield* PubSub.sliding<void>(1);
    if (options.due !== undefined) {
      const earliest = options.due;
      yield* Stream.merge(
        SubscriptionRef.changes(latest).pipe(Stream.filter(Option.isSome)),
        Stream.fromPubSub(rearmed),
      ).pipe(
        Stream.switchMap(() =>
          Stream.fromEffect(
            Effect.gen(function* () {
              const at = yield* earliest;
              if (!Number.isFinite(at)) {
                return yield* Effect.never;
              }
              yield* Effect.sleep(Math.max(0, at - (yield* Clock.currentTimeMillis)));
            }),
          ),
        ),
        Stream.runForEach(() => PubSub.publish(due, undefined)),
        Effect.forkScoped,
      );
    }
    yield* Stream.concat(
      Stream.make(0),
      Stream.mergeAll([changes, options.refresh ?? Stream.never, Stream.fromPubSub(due)], {
        concurrency: "unbounded",
      }),
    ).pipe(
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      // WARNING: a failed build is skipped: the last board stands until a change builds again.
      Stream.mapEffect(() => {
        const covers = noted();
        return timed.pipe(
          Effect.map((board) => Option.some({ covers, board })),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("the board could not be built", cause).pipe(
                  Effect.as(Option.none()),
                ),
          ),
        );
      }),
      Stream.runForEach((built) =>
        (Option.isSome(built) ? SubscriptionRef.set(latest, built) : Effect.void).pipe(
          Effect.andThen(Effect.suspend(() => (rest > 0 ? Effect.sleep(rest) : Effect.void))),
        ),
      ),
      Effect.forkScoped,
    );
    const boards = Stream.transformPull(
      Stream.unwrap(
        Effect.sync(() => {
          const since = noted();
          return SubscriptionRef.changes(latest).pipe(
            // WARNING: a slow reader skips to the latest board; a client is told by diff.
            Stream.buffer({ capacity: 1, strategy: "sliding" }),
            Stream.filter(Option.isSome),
            Stream.map((built) => built.value),
            Stream.filter((built) => built.covers >= since),
            Stream.map((built) => built.board),
          );
        }),
      ),
      (pull) => Effect.map(Foreground, ({ wait }) => wait(pull)),
    );
    const latestBoard = SubscriptionRef.changes(latest).pipe(
      Stream.filter(Option.isSome),
      Stream.map((built) => built.value.board),
      Stream.runHead,
      Effect.flatMap((board) =>
        Option.isSome(board) ? Effect.succeed(board.value) : Effect.never,
      ),
      (effect) => Effect.flatMap(Foreground, ({ wait }) => wait(effect)),
    );
    const built = SubscriptionRef.changes(latest).pipe(
      Stream.filter(Option.isSome),
      Stream.map((one) => one.value),
    );
    return {
      boards,
      latest: latestBoard,
      built,
      noted,
      due: Stream.fromPubSub(due),
      rearm: PubSub.publish(rearmed, undefined).pipe(Effect.asVoid),
    };
  });

export interface Board {
  readonly tasks: ReadonlyArray<TaskView>;
  readonly projects: ReadonlyArray<ProjectView>;
  readonly suggestions?: ReadonlyArray<ProjectSuggestion>;
}

export type BoardHead = Omit<BoardSnapshot, "_tag" | "tasks" | "seq" | "projects" | "suggestions">;

export const boardDiff = () => {
  let seq = 0;
  let told: Map<string, { readonly view: TaskView; readonly text: string }> | null = null;
  let toldProjects: string | null = null;
  const changesTo = (views: ReadonlyArray<TaskView>) => {
    const now = new Map(
      Arr.map(views, (view) => {
        const was = told?.get(view.id);
        return [view.id, was?.view === view ? was : { view, text: stringifyJson(view) }] as const;
      }),
    );
    const out: Array<BoardMessage> = [];
    for (const view of views) {
      if (told?.get(view.id)?.text !== now.get(view.id)!.text) {
        out.push({ _tag: "Upsert", seq: ++seq, task: view });
      }
    }
    for (const id of told?.keys() ?? []) {
      if (!now.has(id)) {
        out.push({ _tag: "Remove", seq: ++seq, id });
      }
    }
    told = now;
    return out;
  };
  return ({ tasks, projects, suggestions }: Board) => {
    const said = stringifyJson([projects, suggestions ?? []]);
    const projectsMoved = said !== toldProjects;
    toldProjects = said;
    if (told === null) {
      changesTo(tasks);
      return { seq, changes: null };
    }
    const changes = changesTo(tasks);
    if (projectsMoved) {
      const changed: BoardMessage = { _tag: "Projects", seq: ++seq, projects };
      changes.push(suggestions === undefined ? changed : { ...changed, suggestions });
    }
    return { seq, changes };
  };
};

export const boardMessages = <R>(options: {
  readonly head: BoardHead;
  readonly boards: Stream.Stream<Board, never, R>;
}) =>
  Stream.unwrap(
    Effect.sync(() => {
      const diff = boardDiff();
      return options.boards.pipe(
        Stream.flatMap((board) => {
          const { seq, changes } = diff(board);
          if (changes !== null) {
            return Stream.fromIterable(changes);
          }
          const snapshot: BoardSnapshot = {
            _tag: "Snapshot",
            ...options.head,
            projects: board.projects,
            tasks: board.tasks,
            seq,
          };
          return Stream.make(
            board.suggestions === undefined
              ? snapshot
              : { ...snapshot, suggestions: board.suggestions },
          );
        }),
      );
    }),
  );
