import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Deferred, Effect, Fiber, FileSystem, Latch, PubSub, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { buildBoard } from "../src/board";
import type { RecordUnchanged, RunDetail } from "../src/board-model";
import { readEnv } from "../src/env";
import { Foreground, makeForeground } from "../src/foreground";
import { recordBase, recordFlow, recordFrames } from "../src/record";
import type { RecordSources } from "../src/record";
import { timedFlow } from "../src/flow-timing";
import { makeRunModel } from "../src/run-model";
import type { RunFacts } from "../src/runs";
import { writeTask } from "../src/task";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { madeRun } from "./support/records";

type Frame = RunDetail | RecordUnchanged | null;

const isDone = (frame: Frame): frame is RunDetail =>
  frame !== null && !("_tag" in frame) && (frame.pending ?? []).length === 0;

const stateOf = (count: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-record-" });
    const runs = yield* Effect.forEach(Arr.range(1, count), (n) =>
      Effect.gen(function* () {
        const task = `task-${n}`;
        yield* writeTask({
          id: task,
          workspace: `w${n}`,
          label: `project | Work ${n}`,
          cwd: "/project",
          created_at: "2026-10-30T09:00:00Z",
        });
        const run = yield* madeRun(dir, {
          id: `r${n}`,
          task,
          state: n % 2 === 0 ? "succeeded" : "running",
          created: "2026-10-30T09:00:00Z",
          finished: n % 2 === 0 ? "2026-10-30T09:30:00Z" : null,
        });
        yield* fs.writeFileString(`${run.dir}/log.txt`, "started\n");
        yield* fs.writeFileString(`${run.evidence}/notes.txt`, "kept\n");
        yield* fs.makeDirectory(`${dir}/agents/${run.id}`, { recursive: true });
        yield* fs.writeFileString(`${dir}/agents/${run.id}/launches`, "");
        return run;
      }),
    );
    return { dir, runs };
  });

const loggedModel = (dir: string, reads: Array<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const logged = (path: string) => Effect.sync(() => reads.push(path));
    return yield* makeRunModel(dir, "installation").pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readFileString: (path, encoding) =>
          logged(path).pipe(Effect.andThen(fs.readFileString(path, encoding))),
        readDirectory: (path, options) =>
          logged(path).pipe(Effect.andThen(fs.readDirectory(path, options))),
        exists: (path) => logged(path).pipe(Effect.andThen(fs.exists(path))),
        stat: (path) => logged(path).pipe(Effect.andThen(fs.stat(path))),
      }),
    );
  });

const sourcesOf: (
  dir: string,
  model: Effect.Success<ReturnType<typeof makeRunModel>>,
  runs: ReadonlyArray<RunFacts>,
  started?: Effect.Effect<void>,
) => RecordSources = (dir, model, runs, started = Effect.void) => ({
  env: readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" }),
  model,
  related: (runId, also) => {
    const task = Arr.findFirst(runs, (one) => one.id === runId);
    return started.pipe(
      Effect.as(
        Arr.filter(
          runs,
          (one) => also.includes(one.id) || (task._tag === "Some" && one.task === task.value.task),
        ),
      ),
    );
  },
  alive: Effect.succeed([]),
  offers: () => Effect.succeed([]),
  mr: () => Effect.succeed(null),
});

const KEY = { tail: true, pages: 1, refreshMr: false, parts: true } as const;

test("a Flow-only read preserves the record's Flow without waiting for its attachments", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, runs } = yield* stateOf(1);
      const run = runs[0];
      const clock = yield* TestClock.make();
      yield* Effect.gen(function* () {
        const before = yield* makeRunModel(dir, "installation");
        const full = yield* recordBase(sourcesOf(dir, before, runs), run.id, 1);
        expect(full?.detail.flow).toBeDefined();
        const attachments = yield* Deferred.make<void>();
        const model = yield* makeRunModel(dir, "installation").pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readDirectory: (path, options) =>
              path === `${run.dir}/attachments`
                ? Deferred.succeed(attachments, undefined).pipe(Effect.andThen(Effect.never))
                : fs.readDirectory(path, options),
          }),
        );
        const flow = yield* Effect.raceFirst(
          recordFlow(sourcesOf(dir, model, runs), run.id),
          Deferred.await(attachments).pipe(
            Effect.andThen(Effect.fail("Flow waited for attachments")),
          ),
        );
        expect(flow).toEqual(timedFlow(full!.detail.flow!, yield* Clock.currentTimeMillis));
      }).pipe(Effect.provideService(Clock.Clock, clock));
    }),
  ));

test("opening a settled History Run's record keeps none of its rendered plan", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, runs } = yield* stateOf(2);
      const history = runs[1]!;
      yield* fs.makeDirectory(`${history.dir}/plan/issues`, { recursive: true });
      yield* fs.writeFileString(`${history.dir}/plan/SPEC.md`, "# Spec\n");
      yield* fs.writeFileString(`${history.dir}/plan/issues/01-a.md`, "# A\n- [ ] one\n");
      const model = yield* makeRunModel(dir, "installation");
      const sources = sourcesOf(dir, model, runs);
      model.hold(new Set([runs[0].id]));

      const planOf = () =>
        recordFrames(sources, { runId: history.id, ...KEY }, Stream.never).pipe(
          Stream.filter(isDone),
          Stream.take(1),
          Stream.runCollect,
          Effect.map((frames) => frames[0]?.plan),
        );
      const first = yield* planOf();
      model.hold(new Set([runs[0].id, history.id]));
      const live = yield* planOf();

      expect(first?.tickets[0]?.title).toBe("A");
      expect(live).not.toBe(first);
    }),
  ));

test("a bare tick reads none of a record's files and sends nothing; a change sends one frame", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, runs } = yield* stateOf(3);
      const reads: Array<string> = [];
      const model = yield* loggedModel(dir, reads);
      const run = runs[0];
      const poked = yield* Queue.unbounded<void>();
      const frames = yield* Queue.unbounded<Frame>();
      const builds = yield* Queue.unbounded<number>();
      const started = Effect.suspend(() => Queue.offer(builds, reads.length));
      const changes = Stream.merge(Stream.fromQueue(poked), Stream.tick("5 seconds"));
      yield* recordFrames(
        sourcesOf(dir, model, runs, Effect.asVoid(started)),
        { ...KEY, runId: run.id },
        changes,
      ).pipe(
        Stream.runForEach((frame) => Queue.offer(frames, frame)),
        Effect.forkScoped,
      );
      let first = yield* Queue.take(frames);
      while (!isDone(first)) {
        first = yield* Queue.take(frames);
      }

      yield* Effect.replicateEffect(Queue.take(builds), 2);
      let quiet = 0;
      for (const tick of Arr.range(1, 12)) {
        yield* TestClock.withLive(Effect.sleep("20 millis"));
        yield* TestClock.adjust("5 seconds");
        const at = yield* Queue.take(builds);
        if (tick === 1) {
          quiet = at;
        }
      }
      yield* fs.makeDirectory(`${run.dir}/handoffs`, { recursive: true });
      yield* model.writing.writeFileString(`${run.dir}/handoffs/next.md`, "the next step\n");
      yield* Queue.offer(poked, undefined);
      const ticked = yield* Queue.take(builds);
      const after = yield* Queue.take(frames);

      expect(reads.slice(quiet, ticked)).toEqual([]);
      expect(isDone(after) && after.handoffFiles).toEqual([{ name: "next.md", bytes: 14 }]);
      expect(isDone(after) && after.revision!.seq > first.revision!.seq).toBe(true);
      expect(yield* Queue.size(frames)).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("opening a record among 500 Runs reads no file of another Task's Runs", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, runs } = yield* stateOf(500);
      const reads: Array<string> = [];
      const model = yield* loggedModel(dir, reads);
      const run = runs[41]!;
      const shown = yield* recordFrames(
        sourcesOf(dir, model, runs),
        { ...KEY, runId: run.id },
        Stream.never,
      ).pipe(Stream.takeUntil(isDone), Stream.runCollect);
      const others = Arr.flatMap(
        Arr.filter(runs, (one) => one.task !== run.task),
        (one: RunFacts) => [
          `${dir}/runs/${one.id}`,
          `${dir}/agents/${one.id}`,
          `${dir}/evidence/${one.id}`,
        ],
      );
      const theirs = Arr.filter(reads, (path) =>
        Arr.some(others, (other) => path === other || Str.startsWith(`${other}/`)(path)),
      );

      expect(Arr.some(shown, isDone)).toBe(true);
      expect(Arr.some(reads, Str.startsWith(run.dir))).toBe(true);
      expect(theirs).toEqual([]);
    }),
  ));

test("a record opened while a board pass over 500 Runs is held at a slice boundary is sent before the pass ends", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, runs } = yield* stateOf(500);
      const model = yield* makeRunModel(dir, "installation");
      const foreground = yield* makeForeground;
      const reached = yield* Deferred.make<void>();
      const held = yield* Latch.make(false);
      let boundaries = 0;
      const pass = yield* buildBoard({
        env: readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" }),
        runs,
        registered: [],
        offers: () => Effect.succeed([]),
        cards: { revision: model.highest, kept: new Map() },
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, model.reading),
        Effect.provideService(Foreground, {
          ...foreground,
          boundary: Effect.suspend(() =>
            ++boundaries === 10
              ? Effect.andThen(Deferred.succeed(reached, undefined), held.await)
              : foreground.boundary,
          ),
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(reached);

      const first = yield* recordFrames(
        sourcesOf(dir, model, runs),
        { ...KEY, runId: runs[499]!.id },
        Stream.never,
      ).pipe(
        Stream.runHead,
        Effect.provideService(Foreground, foreground),
        Effect.timeoutOption("10 seconds"),
      );

      expect(first._tag === "Some" && first.value._tag === "Some").toBe(true);
      expect(boundaries).toBe(10);
      expect(pass.pollUnsafe()).toBeUndefined();
      yield* held.open;
      yield* Fiber.join(pass);
      expect(boundaries).toBeGreaterThan(400);
    }),
  ));

test("a going Run's record shows an edit to its checkout on its next frame", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-record-diff-" });
      const repo = `${dir}/repo`;
      yield* fs.makeDirectory(repo);
      const git = (...args: Array<string>) =>
        exec(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo });
      yield* git("init", "-q", "-b", "main");
      yield* fs.writeFileString(`${repo}/kept.txt`, "kept\n");
      yield* git("add", ".");
      yield* git("commit", "-q", "-m", "first");
      yield* git("checkout", "-q", "-b", "work");
      const run = yield* madeRun(dir, {
        id: "r1",
        state: "running",
        cwd: repo,
        branch: "work",
        created: "2026-10-30T09:00:00Z",
        finished: null,
      });
      const model = yield* makeRunModel(dir, "installation");
      const poked = yield* Queue.unbounded<void>();
      const frames = yield* Queue.unbounded<Frame>();
      yield* recordFrames(
        sourcesOf(dir, model, [run]),
        { ...KEY, runId: run.id },
        Stream.fromQueue(poked),
      ).pipe(
        Stream.runForEach((frame) => Queue.offer(frames, frame)),
        Effect.forkScoped,
      );
      let first = yield* Queue.take(frames);
      while (!isDone(first)) {
        first = yield* Queue.take(frames);
      }
      expect(first.diff?.files ?? []).toEqual([]);

      yield* fs.writeFileString(`${repo}/new.txt`, "hello\n");
      yield* Queue.offer(poked, undefined);
      let next = yield* Queue.take(frames);
      while (!isDone(next)) {
        next = yield* Queue.take(frames);
      }
      expect(Arr.map(next.diff?.files ?? [], (file) => file.path)).toEqual(["new.txt"]);
    }),
  ));

test("a write while a record's first parts are read is sent once they are", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, runs } = yield* stateOf(1);
      const model = yield* makeRunModel(dir, "installation");
      const run = runs[0];
      const writes = yield* PubSub.unbounded<void>();
      const reading = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void>();
      const frames = yield* Queue.unbounded<Frame>();
      yield* recordFrames(
        {
          ...sourcesOf(dir, model, runs),
          mr: () =>
            Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(Deferred.await(written)),
              Effect.as(null),
            ),
        },
        { ...KEY, runId: run.id },
        Stream.fromPubSub(writes),
      ).pipe(
        Stream.runForEach((frame) => Queue.offer(frames, frame)),
        Effect.forkScoped,
      );
      yield* Deferred.await(reading);
      yield* fs.makeDirectory(`${run.dir}/handoffs`, { recursive: true });
      yield* model.writing.writeFileString(`${run.dir}/handoffs/next.md`, "the next step\n");
      yield* PubSub.publish(writes, undefined);
      yield* Deferred.succeed(written, undefined);

      const handedOff = Effect.gen(function* () {
        for (;;) {
          const frame = yield* Queue.take(frames);
          if (isDone(frame) && (frame.handoffFiles ?? []).length > 0) {
            return frame.handoffFiles;
          }
        }
      });
      const shown = yield* handedOff.pipe(Effect.timeoutOption("3 seconds"));
      expect(shown._tag === "Some" && shown.value).toEqual([{ name: "next.md", bytes: 14 }]);
    }),
  ));
