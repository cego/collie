import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import {
  Clock,
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Logger,
  Option,
  Path,
  Queue,
  Schema,
  Stream,
  flow as Schemaflow,
  Result,
  SubscriptionRef,
} from "effect";
import type { Duration } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { BoardMessage, PaneAt, PROTOCOL, TaskView, recordIn, sectionOf } from "../src/board-model";
import type { Flow, BoardSnapshot, ProjectView } from "../src/board-model";
import { buildBoard } from "../src/board";
import { boardDiff, boardMessages, shareBoard } from "../src/board-stream";
import { managerFace } from "../src/manager";
import { recordDisposition } from "../src/disposition";
import { readEnv } from "../src/env";
import { readLogTail } from "../src/run-log";
import {
  BUILD,
  boardTableWrites,
  connect,
  frontDoor,
  socketOf,
  timingFirstValues,
} from "../src/host";
import { Foreground, makeForeground, servedNow } from "../src/foreground";
import { makeRunModel } from "../src/run-model";
import { foundationLayer } from "../src/engine";
import { Store } from "../src/store";
import { MERGE_REQUESTS, MergeRequests } from "../src/merge-requests";
import { RUN_RECORDS, RunRecords } from "../src/run-records";
import { writeTask } from "../src/task";
import { epochMs, isoAt } from "../src/time";
import { TestClock } from "effect/testing";
import { fastForward, runEffect } from "./support/effect";
import { stopHost, until } from "./support/host";
import { task } from "./support/task";
import { madeRun, recordsAt } from "./support/records";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const firstSnapshot = (state: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const door = yield* frontDoor(socketOf(state));
      const first = yield* door.boardFresh();
      return first._tag === "Snapshot" ? first : null;
    }),
  ).pipe(Effect.orDie);

const recordDisposed = (world: World, runId: string, kind: "merged" | "abandoned" | "superseded") =>
  collie(world, ["run", "disposition", runId, "--as", kind]).pipe(
    Effect.tap((said) => Effect.sync(() => expect(said.envelope.ok).toBe(true))),
  );

test("a client reads a snapshot, then keyed changes as a Run is recorded, then a fresh snapshot", () =>
  proves(
    "collie-board-stream-",
    (world) =>
      Effect.gen(function* () {
        yield* writeTask({
          id: "task-1",
          workspace: "w1",
          label: "project | Stream changes",
          cwd: world.project,
          created_at: "2026-10-01T09:00:00Z",
        }).pipe(Effect.provide(recordsAt(world.state)), Effect.orDie);
        const started = yield* collie(world, [
          "run",
          "start",
          "plain",
          "--task",
          "task-1",
          "--input",
          "note=hi",
        ]);
        expect(started.envelope.ok).toBe(true);

        const disposed = (kind: string) => (message: BoardMessage) =>
          message._tag === "Upsert" && message.task.disposition === kind;
        const merged = disposed("merged");
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        yield* door.boardFresh().pipe(Effect.orDie);
        const opened = yield* Deferred.make<BoardSnapshot>();
        const reading = yield* door.board().pipe(
          Stream.tap((message) =>
            message._tag === "Snapshot" ? Deferred.succeed(opened, message) : Effect.void,
          ),
          Stream.takeUntil(merged),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const alongside = yield* (yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie))
          .board()
          .pipe(Stream.filter(merged), Stream.runHead, Effect.forkScoped);
        const snapshot = yield* Deferred.await(opened);
        expect(snapshot.protocol).toBe(PROTOCOL);
        expect(snapshot.build).toBe(BUILD);
        expect(snapshot.installation).not.toBe("");
        expect(Arr.map(snapshot.tasks, (task) => task.name)).toEqual(["Stream changes"]);
        const runId = snapshot.tasks[0]!.run;

        yield* recordDisposed(world, runId, "merged");

        const messages = yield* Fiber.join(reading).pipe(Effect.timeout("20 seconds"));
        expect((yield* Fiber.join(alongside).pipe(Effect.timeout("20 seconds")))._tag).toBe("Some");
        const changes = Arr.filter(messages.slice(1), (message) => message._tag !== "Unknown");
        expect(Arr.every(changes, (message) => message._tag !== "Snapshot")).toBe(true);
        const seqs = [snapshot.seq, ...Arr.map(changes, (message) => message.seq)];
        expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
        expect(new Set(seqs).size).toBe(seqs.length);
        const last = changes.at(-1)!;
        expect(last._tag === "Upsert" && last.task.id).toBe(snapshot.tasks[0]!.id);

        const again = yield* firstSnapshot(world.state);
        expect(again?._tag).toBe("Snapshot");
        expect(again?.tasks[0]?.disposition).toBe("merged");

        const printed = yield* collie(world, ["board"]);
        const cards = (yield* Schema.decodeUnknownEffect(
          Schema.Struct({ tasks: Schema.Array(TaskView) }),
        )(printed.envelope.data).pipe(Effect.orDie)).tasks;
        expect(Arr.map(cards, ({ id, name, sentence }) => ({ id, name, sentence }))).toEqual(
          Arr.map(again!.tasks, ({ id, name, sentence }) => ({ id, name, sentence })),
        );

        const abandoned = disposed("abandoned");
        const back = yield* (yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie))
          .board()
          .pipe(
            Stream.tap((message) =>
              message._tag === "Snapshot" ? recordDisposed(world, runId, "abandoned") : Effect.void,
            ),
            Stream.filter(abandoned),
            Stream.runHead,
            Effect.forkScoped,
          );
        expect((yield* Fiber.join(back).pipe(Effect.timeout("20 seconds")))._tag).toBe("Some");
        yield* stopHost(world.state);
      }),
    ["plain.workflow.ts"],
  ));

test("two clients of one host read the same board", () =>
  proves(
    "collie-board-shared-",
    (world) =>
      Effect.gen(function* () {
        const started = yield* collie(world, ["run", "start", "plain", "--input", "note=hi"]);
        expect(started.envelope.ok).toBe(true);
        const { runId } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ runId: Schema.String }),
        )(started.envelope.data).pipe(Effect.orDie);
        expect((yield* collie(world, ["run", "wait", runId])).envelope.ok).toBe(true);
        yield* until(
          () => firstSnapshot(world.state),
          (snapshot) => snapshot?.tasks[0]?.state === "done",
        );
        const [first, second] = yield* Effect.all(
          [firstSnapshot(world.state), firstSnapshot(world.state)],
          { concurrency: "unbounded" },
        );
        yield* stopHost(world.state);
        expect(
          Option.getOrUndefined(
            Option.map(Option.fromNullishOr(first), (present) =>
              Arr.map(present.tasks, (one) => one.name),
            ),
          ),
        ).toEqual(["Hi"]);
        const ageless = (tasks: ReadonlyArray<TaskView> = []) =>
          Arr.map(tasks, (task) => ({ ...task, age: null }));
        expect(ageless(second?.tasks)).toEqual(ageless(first?.tasks));
      }),
    ["plain.workflow.ts"],
  ));

const readsOnlyOnTicks = (drawer: boolean) =>
  proves(
    "collie-board-reading-",
    (world) =>
      Effect.gen(function* () {
        yield* writeTask({
          id: "task-1",
          workspace: "w1",
          label: "project | Plain",
          cwd: world.project,
          created_at: "2026-10-01T09:00:00Z",
        }).pipe(Effect.provide(recordsAt(world.state)), Effect.orDie);
        const started = yield* collie(world, [
          "run",
          "start",
          "plain",
          "--task",
          "task-1",
          "--input",
          "note=hi",
        ]);
        const { runId } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ runId: Schema.String }),
        )(started.envelope.data).pipe(Effect.orDie);
        expect((yield* collie(world, ["run", "wait", runId])).envelope.ok).toBe(true);
        yield* until(
          () => firstSnapshot(world.state),
          (snapshot) => snapshot?.tasks[0]?.state === "done",
        );
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        if (drawer) {
          const opened = yield* Deferred.make<void>();
          yield* door.runDetail({ runId, tail: false, pages: 1, refreshMr: false }).pipe(
            Stream.map(recordIn),
            Stream.tap(() => Deferred.succeed(opened, undefined)),
            Stream.runDrain,
            Effect.ignore,
            Effect.forkScoped,
          );
          yield* Deferred.await(opened);
        }
        const log = `${(yield* Path.Path).dirname(world.state)}/core-calls.jsonl`;
        const lists = Effect.map(
          Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(log)),
          (text) =>
            Arr.filter(Str.split(text, "\n"), (line) => /"cmd":"terminal\.list"/.test(line)).length,
        ).pipe(Effect.orDie);
        const before = yield* lists;
        expect(before).toBeGreaterThan(0);
        const since = yield* Clock.currentTimeMillis;
        for (const kind of [
          "merged",
          "abandoned",
          "merged",
          "abandoned",
          "merged",
          "abandoned",
        ] as const) {
          const shown = yield* door.board().pipe(
            Stream.filter((message) =>
              message._tag === "Snapshot"
                ? Arr.some(message.tasks, (one) => one.disposition === kind)
                : message._tag === "Upsert" && message.task.disposition === kind,
            ),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* recordDisposed(world, runId, kind);
          expect((yield* Fiber.join(shown).pipe(Effect.timeout("20 seconds")))._tag).toBe("Some");
        }
        const ticks = Math.ceil(((yield* Clock.currentTimeMillis) - since) / 5000);
        expect((yield* lists) - before).toBeLessThanOrEqual(2 * ticks);
        yield* stopHost(world.state);
      }),
    ["plain.workflow.ts"],
  );

test("a write under the state directory rebuilds the board on core's last reading of its agents", () =>
  readsOnlyOnTicks(false));

test("a Run's open drawer follows the board's reading of core, and reads none of its own", () =>
  readsOnlyOnTicks(true));

const asJson = Schemaflow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);
const actionsOf = (flow: Flow | null | undefined, agent: string) =>
  Option.getOrUndefined(
    Option.flatMap(Option.fromNullishOr(flow), (present_) =>
      Option.map(
        Option.fromNullishOr(
          Option.getOrUndefined(
            Arr.findFirst(
              Arr.flatMap(present_.lanes, (lane) =>
                Arr.flatMap(lane.nodes, (node) => [node, ...node.runs]),
              ),
              (one) => one.agent === agent,
            ),
          ),
        ),
        (present__) => present__.actions,
      ),
    ),
  );

test("run show says whether a Run's agent is alive as core lists it now, and a drawer opened after it draws the same", () =>
  proves(
    "collie-show-alive-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${world.home}/outputs.json`, asJson([{ verdict: "done" }]));
        const started = yield* collie(world, [
          "run",
          "start",
          "attended",
          "--input",
          "work=the link",
        ]);
        const { runId } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ runId: Schema.String }),
        )(started.envelope.data).pipe(Effect.orDie);
        const agent = `${runId}-build-r1`;
        const client = yield* connect(world.state);
        const shown = () =>
          Effect.map(client.shown({ runId }), (one) => actionsOf(one?.flow, agent));
        const door = yield* frontDoor(socketOf(world.state));
        const drawn = () =>
          door.runDetail({ runId, tail: false, pages: 1, refreshMr: false }).pipe(
            Stream.map(recordIn),
            Stream.runHead,
            Effect.map((one) => actionsOf(Option.getOrNull(one)?.flow, agent)),
          );
        yield* until(shown, (actions) => actions?.includes("tell") === true);
        yield* until(drawn, (actions) => actions?.includes("tell") === true);

        yield* core.exit(agent, 0);

        expect(yield* shown()).not.toContain("tell");
        expect(yield* drawn()).not.toContain("tell");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["attended.workflow.ts"],
  ));

test("a host's board says its task_chat takes text, so Desktop offers plan comments to the Task chat", () =>
  proves(
    "collie-board-task-chat-text-",
    (world) =>
      Effect.gen(function* () {
        expect((yield* collie(world, ["board"])).envelope.ok).toBe(true);
        const snapshot = yield* firstSnapshot(world.state);
        yield* stopHost(world.state);
        expect(snapshot?.taskChatText).toBe(true);
      }),
    [],
  ));

test("the installation id is the state directory's, through a host restart", () =>
  proves(
    "collie-board-installation-",
    (world) =>
      Effect.gen(function* () {
        expect((yield* collie(world, ["board"])).envelope.ok).toBe(true);
        const before = yield* firstSnapshot(world.state);
        yield* stopHost(world.state);
        expect((yield* collie(world, ["board"])).envelope.ok).toBe(true);
        const after = yield* firstSnapshot(world.state);
        yield* stopHost(world.state);
        expect(after?.installation).toBe(before!.installation);
      }),
    [],
  ));

test("a kind of message this client does not know is read, and a broken known one refused", () => {
  const decode = Schemaflow(Schema.decodeUnknownResult(BoardMessage), Result.getOrThrow);
  expect(decode({ _tag: "Herded", seq: 4, herd: "x" })).toEqual({
    _tag: "Unknown",
    kind: "Herded",
    seq: 4,
  });
  expect(() => decode({ _tag: "Upsert", seq: 5 })).toThrow();
});

test("an older host's focus, which names no pane, still decodes", () => {
  const decode = Schemaflow(Schema.decodeUnknownResult(PaneAt), Result.getOrThrow);
  expect(decode({ session: null, workspace: "w", tab: "t" })).toEqual({
    session: null,
    workspace: "w",
    tab: "t",
  });
  expect(decode({ session: "work", workspace: "w", tab: "t", pane: "1-2" }).pane).toBe("1-2");
});

const HEAD = { installation: "i", build: "b", protocol: PROTOCOL, herds: [] };

const handBuilt = Effect.gen(function* () {
  const builds = yield* Queue.unbounded<ReadonlyArray<TaskView> | "fails">();
  const changed = yield* Queue.unbounded<void>();
  let calls = 0;
  const build = Effect.suspend(() => {
    calls++;
    return Queue.take(builds);
  }).pipe(
    Effect.filterOrFail(
      (next) => next !== "fails",
      () => "unreadable" as const,
    ),
  );
  const { boards } = yield* shareBoard({ build, changed: Stream.fromQueue(changed) });
  const projects = yield* SubscriptionRef.make<ReadonlyArray<ProjectView>>([]);
  const withProjects = boards.pipe(
    Stream.mapEffect((tasks) =>
      Effect.map(SubscriptionRef.get(projects), (projects) => ({ tasks, projects })),
    ),
  );
  const follow = (count: number) =>
    boardMessages({ head: HEAD, boards: withProjects }).pipe(
      Stream.take(count),
      Stream.runCollect,
      Effect.forkScoped,
    );
  const built = (next: ReadonlyArray<TaskView> | "fails") =>
    Queue.offer(builds, next).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          while ((yield* Queue.size(builds)) > 0) {
            yield* Effect.yieldNow;
          }
        }),
      ),
    );
  return { builds, changed, boards, projects, follow, built, calls: () => calls };
});

const payment = {
  installation: "i",
  id: "project-payments",
  name: "Payments",
  starred: false,
  archived: false,
  tasks: 0,
  needs: 0,
};
const one = task({ id: "a" });
const two = task({ id: "b" });
const tags = (messages: ReadonlyArray<BoardMessage>) =>
  Arr.map(messages, (message) => message._tag);
const seqs = (messages: ReadonlyArray<BoardMessage>) =>
  Arr.map(messages, (message) => ("seq" in message ? message.seq : null));

test("two clients of one board cost one build per change, and each is told what changed", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const hand = yield* handBuilt;
        const first = yield* hand.follow(2);
        const second = yield* hand.follow(2);
        yield* hand.built([one, two]);
        yield* Queue.offer(hand.changed, undefined);
        yield* Queue.offer(hand.builds, [{ ...one, sentence: "Moved." }, two]);
        const told = [yield* Fiber.join(first), yield* Fiber.join(second)];
        for (const messages of told) {
          expect(tags(messages)).toEqual(["Snapshot", "Upsert"]);
          expect(seqs(messages)).toEqual([2, 3]);
        }
        expect(hand.calls()).toBe(2);
      }),
    ),
  ));

test("a client arriving after a build is told that board, and nothing is built for it", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const hand = yield* handBuilt;
        yield* Queue.offer(hand.builds, [one]);
        yield* Fiber.join(yield* hand.follow(1));
        const late = yield* Fiber.join(yield* hand.follow(1));
        expect(late).toEqual([{ _tag: "Snapshot", ...HEAD, projects: [], tasks: [one], seq: 1 }]);
        expect(hand.calls()).toBe(1);
      }),
    ),
  ));

test("a paused Manager changing from one override to another reaches a watching client without a wake", () => {
  const diff = boardDiff();
  const changed = (agent: string) => {
    const manager = managerFace(
      {
        project: payment.id,
        terminal: "collie-manager-project-payments",
        harness: "claude",
        model: "opus",
        effort: "high",
        status: "idle",
      },
      { manager: { agent }, wake: { paused: true } },
      undefined,
      false,
    );
    const projects = manager === undefined ? [payment] : [{ ...payment, manager }];
    return diff({ tasks: [], projects }).changes;
  };
  changed("claude/sonnet");
  expect(changed("codex/gpt-5.5")).toMatchObject([
    { _tag: "Projects", projects: [{ manager: { paused: true, harness: "claude" } }] },
  ]);
  expect(changed("codex/gpt-5.5")).toEqual([]);
});

test("a Project made with no Task changing reaches a watching client", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const hand = yield* handBuilt;
        const watching = yield* hand.follow(2);
        yield* hand.built([one]);
        yield* SubscriptionRef.set(hand.projects, [payment]);
        yield* Queue.offer(hand.changed, undefined);
        yield* hand.built([one]);
        const messages = yield* Fiber.join(watching);
        expect(tags(messages)).toEqual(["Snapshot", "Projects"]);
        const [_, changed] = messages;
        expect(changed).toMatchObject({
          _tag: "Projects",
          projects: [{ id: "project-payments", name: "Payments", tasks: 0, needs: 0 }],
        });
      }),
    ),
  ));
test("a client arriving before the first build is told its snapshot once that build is done", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const hand = yield* handBuilt;
        const early = yield* hand.follow(1);
        yield* Effect.yieldNow;
        expect(early.pollUnsafe()).toBeUndefined();
        yield* Queue.offer(hand.builds, [two]);
        expect(yield* Fiber.join(early)).toEqual([
          { _tag: "Snapshot", ...HEAD, projects: [], tasks: [two], seq: 1 },
        ]);
      }),
    ),
  ));

test("changes that arrive during a build are folded into one more build", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const hand = yield* handBuilt;
        const following = yield* hand.follow(1);
        while (hand.calls() === 0) {
          yield* Effect.yieldNow;
        }
        yield* Queue.offerAll(hand.changed, [undefined, undefined, undefined]);
        yield* hand.built([one]);
        yield* hand.built([one, two]);
        yield* Fiber.join(following);
        yield* Effect.yieldNow;
        expect(hand.calls()).toBe(2);
      }),
    ),
  ));

test("a build that fails leaves the last board, and the next change builds again", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const hand = yield* handBuilt;
        const following = yield* hand.follow(2);
        yield* hand.built([one, two]);
        yield* Queue.offer(hand.changed, undefined);
        yield* hand.built("fails");
        yield* Queue.offer(hand.changed, undefined);
        yield* Queue.offer(hand.builds, [one, { ...two, sentence: "Moved." }]);
        const messages = yield* Fiber.join(following);
        expect(messages[1]).toEqual({
          _tag: "Upsert",
          seq: 3,
          task: { ...two, sentence: "Moved." },
        });
        expect(hand.calls()).toBe(3);
      }),
    ),
  ));

test("the board is built with nobody subscribed, and every reader of one interval costs one build", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const hand = yield* handBuilt;
        yield* hand.built([one]);
        expect(hand.calls()).toBe(1);
        const clients = [yield* hand.follow(1), yield* hand.follow(1)];
        const latest = [yield* Stream.runHead(hand.boards), yield* Stream.runHead(hand.boards)];
        for (const client of clients) {
          expect(tags(yield* Fiber.join(client))).toEqual(["Snapshot"]);
        }
        expect(Arr.map(latest, (read) => read._tag === "Some" && read.value)).toEqual([
          [one],
          [one],
        ]);
        expect(hand.calls()).toBe(1);
      }),
    ),
  ));

test("the latest board is read at once while a newer one builds, and the first is waited for", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const changed = yield* Queue.unbounded<void>();
        let builds = 0;
        const build = Effect.suspend(() => {
          const board = [task({ id: `built-${++builds}` })];
          return Effect.sleep("10 seconds").pipe(Effect.as(board));
        });
        const { latest } = yield* shareBoard({ build, changed: Stream.fromQueue(changed) });

        const first = yield* Effect.forkChild(latest);
        yield* Effect.yieldNow;
        expect(first.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("10 seconds");
        expect(Arr.map(yield* Fiber.join(first), (view) => view.id)).toEqual(["built-1"]);

        yield* Queue.offer(changed, undefined);
        yield* TestClock.adjust("5 seconds");
        while (builds < 2) {
          yield* Effect.yieldNow;
        }
        const asked = yield* Clock.currentTimeMillis;
        const read = yield* Effect.forkChild(latest);
        for (let turn = 0; turn < 100 && read.pollUnsafe() === undefined; turn++) {
          yield* Effect.yieldNow;
        }
        expect(read.pollUnsafe()).toBeDefined();
        expect(Arr.map(yield* Fiber.join(read), (view) => view.id)).toEqual(["built-1"]);
        expect(yield* Clock.currentTimeMillis).toBe(asked);
        expect(builds).toBe(2);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  ));

test("a build waits as long as the last one took, and at most 5 s, before it starts", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const changed = yield* Queue.unbounded<void>();
        const took = ["2 seconds", "8 seconds", "1 second"] as const;
        const starts: Array<number> = [];
        const build = Effect.gen(function* () {
          starts.push(yield* Clock.currentTimeMillis);
          yield* Effect.sleep(took[starts.length - 1] ?? "0 millis");
          return [one];
        });
        yield* shareBoard({ build, changed: Stream.fromQueue(changed) });
        const settle = Effect.gen(function* () {
          for (let turn = 0; turn < 100; turn++) {
            yield* Effect.yieldNow;
          }
        });
        yield* settle;
        expect(starts).toEqual([0]);
        yield* Queue.offer(changed, undefined);
        yield* TestClock.adjust("2 seconds");
        yield* settle;
        yield* TestClock.adjust("1999 millis");
        yield* settle;
        expect(starts).toEqual([0]);
        yield* TestClock.adjust("1 millis");
        yield* settle;
        expect(starts).toEqual([0, 4000]);
        yield* Queue.offer(changed, undefined);
        yield* TestClock.adjust("8 seconds");
        yield* settle;
        yield* TestClock.adjust("4999 millis");
        yield* settle;
        expect(starts).toEqual([0, 4000]);
        yield* TestClock.adjust("1 millis");
        yield* settle;
        expect(starts).toEqual([0, 4000, 17_000]);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  ));

const warnedDuring = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const warned: Array<string> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") {
        warned.push(String(message));
      }
    });
    yield* effect.pipe(Effect.provide(Logger.layer([logger])));
    return warned;
  });

const builtIn = (took: Duration.Input) =>
  warnedDuring(
    Effect.scoped(
      Effect.gen(function* () {
        const { boards } = yield* shareBoard({
          build: Effect.sleep(took).pipe(Effect.as([one])),
          changed: Stream.never,
        });
        yield* Stream.runHead(boards);
      }),
    ).pipe(fastForward),
  );

test("a build over 2 s is logged at warn with how long it took, and a faster one is not", () =>
  runEffect(
    Effect.gen(function* () {
      const slow = yield* builtIn("3 seconds");
      expect(slow).toHaveLength(1);
      expect(slow[0]).toMatch(/the board took \d+ ms to build/);
      expect(yield* builtIn("1 second")).toEqual([]);
    }),
  ));

test("the benchmark log records a board build below the slow-build threshold", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-board-marks-" });
      const file = `${dir}/marks.log`;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const clock = yield* TestClock.make();
          const began = yield* Deferred.make<void>();
          const finish = yield* Deferred.make<void>();
          const { boards } = yield* shareBoard({
            build: Deferred.succeed(began, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.as([one]),
            ),
            changed: Stream.never,
          }).pipe(Effect.provideService(Clock.Clock, clock));
          yield* Deferred.await(began);
          yield* clock.adjust("125 millis");
          yield* Deferred.succeed(finish, undefined);
          yield* Stream.runHead(boards);
          expect(yield* fs.readFileString(file)).toMatch(/^\d+ board:built 125\n$/);
        }),
      ).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ COLLIE_RECORD_MARKS: file }),
        ),
      );
    }),
  ));

test("re-publishing equal forge and control facts does not build the board", () =>
  runEffect(
    Effect.gen(function* () {
      const state = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      yield* Effect.gen(function* () {
        const forge = yield* MergeRequests;
        const records = yield* RunRecords;
        const at = epochMs("2026-12-03T10:00:00Z");
        yield* TestClock.setTime(at);
        const answer = (ms: number, draft = false) => {
          const read = isoAt(ms);
          return forge.merge(
            new Map([
              [
                "gitlab.example/bench/project!7",
                {
                  state: "open",
                  head: "head",
                  checks: { state: "passed" },
                  draft,
                  read,
                  asked: read,
                },
              ],
            ]),
          );
        };
        yield* answer(at);
        yield* records.setControl("parked", "run-a", "Forge unavailable");
        const reactivity = yield* Reactivity.Reactivity;
        let written = 0;
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            reactivity.registerUnsafe([MERGE_REQUESTS, RUN_RECORDS], () => {
              written++;
            }),
          ),
          (remove) => Effect.sync(remove),
        );
        const subscribed = yield* Deferred.make<void>();
        let builds = 0;
        const { boards } = yield* shareBoard({
          build: Effect.sync(() => ++builds),
          changed: boardTableWrites.pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.drop(1),
          ),
          written: () => written,
        });
        yield* Deferred.await(subscribed);
        const since = Stream.runHead(boards);
        yield* since;
        const first = builds;

        yield* TestClock.adjust("1 second");
        yield* answer(at + 1000);
        yield* since;
        expect(builds - first).toBe(0);

        yield* records.setControl("parked", "run-a", "Forge unavailable");
        yield* records.setControl("parked", "run-b", null);
        yield* since;
        expect(builds - first).toBe(0);

        yield* TestClock.adjust("2 seconds");
        yield* answer(at + 3000, true);
        yield* since;
        expect(builds - first).toBe(1);
        yield* records.setControl("parked", "run-a", null);
        yield* since;
        expect(builds - first).toBe(2);

        const store = yield* Store;
        yield* store
          .admit({
            request: "merge-disposition",
            run: "run-a",
            workflow: "quiet",
            project: state,
            input: {},
            provenance: {},
            options: {},
            generation: "quiet-1",
            execution: "execution-a",
            task: null,
            parent: null,
          })
          .pipe(Effect.orDie);
        yield* TestClock.adjust("1 second");
        yield* recordDisposition(`${state}/runs/run-a`, {
          kind: "merged",
          at: isoAt(at + 4000),
          by: "operator",
          ref: "gitlab.example/bench/project!7",
          note: null,
        });
        yield* since;
        const merged = builds;
        yield* TestClock.adjust("1 second");
        yield* answer(at + 5000, true);
        yield* since;
        expect(builds - merged).toBe(1);
      }).pipe(Effect.provide(recordsAt(state)));
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a read after verify waits for fresh board facts without holding the build's slices", () =>
  runEffect(
    Effect.gen(function* () {
      const foreground = yield* makeForeground;
      const clock = yield* TestClock.make();
      yield* Effect.gen(function* () {
        const changed = yield* Queue.unbounded<void>();
        const rebuilding = yield* Deferred.make<void>();
        const buildAllowed = yield* Deferred.make<void>();
        const reading = yield* Deferred.make<void>();
        const otherStarted = yield* Deferred.make<void>();
        const otherAllowed = yield* Deferred.make<void>();
        let builds = 0;
        let boundaries = 0;
        const { boards } = yield* shareBoard({
          build: Effect.gen(function* () {
            if (++builds === 1) {
              return [task({ id: "fresh", ready: false, mr: null })];
            }
            yield* Deferred.succeed(rebuilding, undefined);
            yield* Deferred.await(buildAllowed);
            for (let at = 0; at < 3; at++) {
              yield* foreground.boundary;
              boundaries++;
            }
            return [
              task({ id: "fresh", ready: true, mr: "https://github.com/cego/collie/pull/1" }),
            ];
          }),
          changed: Stream.fromQueue(changed),
        });
        yield* Stream.runHead(boards);
        const handlers = timingFirstValues({
          verify: () =>
            Stream.fromEffect(Queue.offer(changed, undefined).pipe(Effect.as("Result"))),
          read: () =>
            Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(Stream.runHead(boards)),
              Effect.tap(() => Effect.sync(() => expect(servedNow()).toBe(true))),
              Effect.map(Option.map((cards) => ({ ready: cards[0]?.ready, mr: cards[0]?.mr }))),
            ),
          other: () =>
            Deferred.succeed(otherStarted, undefined).pipe(
              Effect.andThen(Deferred.await(otherAllowed)),
            ),
        });
        yield* Stream.runDrain(handlers.verify());
        yield* Deferred.await(rebuilding);
        const read = yield* handlers.read().pipe(Effect.forkScoped);
        yield* Deferred.await(reading);
        const other = yield* handlers.other().pipe(Effect.forkScoped);
        yield* Deferred.await(otherStarted);
        yield* Deferred.succeed(buildAllowed, undefined);
        yield* clock.adjust("1 millis");
        expect(boundaries).toBe(0);
        yield* Deferred.succeed(otherAllowed, undefined);
        yield* Fiber.join(other);
        yield* clock.adjust("1 millis");
        for (let turn = 0; turn < 100 && read.pollUnsafe() === undefined; turn++) {
          yield* Effect.yieldNow;
        }
        expect(read.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(read)).toEqual(
          Option.some({
            ready: true,
            mr: "https://github.com/cego/collie/pull/1",
          }),
        );
        expect(boundaries).toBe(3);
      }).pipe(
        Effect.provideService(Foreground, foreground),
        Effect.provideService(Clock.Clock, clock),
      );
    }),
  ));

test("a Run recorded in the store is on the board at once, with no tick and no file event", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-board-commit-" });
      yield* Effect.gen(function* () {
        const store = yield* Store;
        const { boards } = yield* shareBoard({
          build: store.runs.pipe(
            Effect.map((rows) => Arr.map(rows, (row) => task({ id: row.run }))),
          ),
          changed: store.changes,
        });
        yield* Stream.runHead(boards);
        yield* store.admit({
          request: "r1",
          run: "run-new",
          workflow: "quiet",
          project: dir,
          input: {},
          provenance: {},
          options: {},
          generation: "quiet-1",
          execution: "e1",
          task: null,
          parent: null,
        });
        const seen = yield* boards.pipe(
          Stream.filter((views) => Arr.some(views, (view) => view.id === "run-new")),
          Stream.runHead,
          Effect.timeout("3 seconds"),
        );
        expect(seen._tag).toBe("Some");
      }).pipe(Effect.provide(foundationLayer({ dir })), Effect.scoped, Effect.orDie);
    }),
  ));

test("a reader that arrives after a change reads a board built after it, not the one before", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        let runs = 0;
        const changed = yield* Queue.unbounded<void>();
        const { boards } = yield* shareBoard({
          build: Effect.sleep("1 second").pipe(Effect.map(() => runs)),
          changed: Stream.fromQueue(changed),
        });
        expect(Option.getOrThrow(yield* Stream.runHead(boards))).toBe(0);
        runs = 1;
        yield* Queue.offer(changed, undefined);
        yield* Effect.yieldNow;
        expect(Option.getOrThrow(yield* Stream.runHead(boards))).toBe(1);
      }),
    ).pipe(fastForward),
  ));

test("a client subscribed before a month-old card is read and pruned is told it is Removed", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-board-pruned-" });
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" });
      const now = yield* Clock.currentTimeMillis;
      const monthAgo = DateTime.makeUnsafe(now - 30 * 86_400_000);
      const run = yield* madeRun(dir, {
        id: "r-old",
        task: "task-1",
        state: "failed",
        branch: "mk/old-work",
        created: DateTime.formatIso(monthAgo),
      });
      yield* fs.writeFileString(`${run.dir}/log.txt`, "started\n");
      yield* fs.utimes(
        `${run.dir}/log.txt`,
        DateTime.toDateUtc(monthAgo),
        DateTime.toDateUtc(monthAgo),
      );
      const model = yield* makeRunModel(dir, "installation");
      const cards = { revision: model.highest, kept: new Map(), markers: new Map() };
      const build = Effect.gen(function* () {
        yield* model.observe([run]);
        return yield* buildBoard({
          env,
          runs: [run],
          tasks: [],
          registered: [],
          proposals: [],
          mrStates: new Map(),
          cards,
        }).pipe(Effect.provideService(FileSystem.FileSystem, model.reading));
      });
      const { boards } = yield* shareBoard({ build, changed: model.changed });
      const told = yield* Queue.unbounded<BoardMessage>();
      yield* boardMessages({
        head: { installation: "installation", build: BUILD, protocol: PROTOCOL, herds: [] },
        boards: boards.pipe(Stream.map((tasks) => ({ tasks, projects: [] }))),
      }).pipe(
        Stream.runForEach((message) => Queue.offer(told, message)),
        Effect.forkScoped,
      );
      const first = yield* Queue.take(told);
      const card = first._tag === "Snapshot" ? first.tasks[0] : undefined;
      expect(card && sectionOf(card)).toBe("waiting");

      yield* readLogTail(run.dir, 4096);
      yield* recordDisposition(run.dir, {
        kind: "abandoned",
        ref: "",
        at: DateTime.formatIso(DateTime.makeUnsafe(now)),
        by: "human",
        note: null,
      });
      model.wrote([run.id]);

      const next = yield* Queue.take(told).pipe(Effect.timeout("10 seconds"));
      expect(next).toMatchObject({ _tag: "Remove", id: card!.id });
    }),
  ));

test("a Task queued while a client watches reaches it without a refresh", () =>
  proves(
    "collie-board-queued-",
    (world) =>
      Effect.gen(function* () {
        yield* collie(world, ["board"]);
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const opened = yield* Deferred.make<BoardSnapshot>();
        const reading = yield* door.board().pipe(
          Stream.tap((message) =>
            message._tag === "Snapshot" ? Deferred.succeed(opened, message) : Effect.void,
          ),
          Stream.filter((message) => message._tag === "Upsert" && message.task.queued === true),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(opened);
        const made = yield* collie(world, [
          "task",
          "create",
          "--instruction",
          "Watch the duplicate refunds",
        ]);
        expect(made.envelope.ok).toBe(true);
        const arrived = yield* Fiber.join(reading).pipe(Effect.timeout("20 seconds"));
        expect(arrived._tag).toBe("Some");
        expect(arrived._tag === "Some" ? arrived.value._tag : "none").toBe("Upsert");
      }),
    [],
  ));
