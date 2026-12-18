import { expect, test } from "bun:test";
import {
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Path,
  Result,
  Schema,
  flow,
} from "effect";
import { TestClock } from "effect/testing";
import { controlDir, readControl } from "../src/compaction";
import type { CompactionPorts, ControlRecord } from "../src/compaction";
import {
  eventsStatusSince,
  postUnrepaired,
  questionsSince,
  ranOutSince,
  stoppedSince,
  takeHarnessQuestions,
  writeEvent,
} from "../src/compactors";
import { runEffect } from "./support/effect";

const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

const sampleControl = (dir: string, endpoint: string | null = "ws://127.0.0.1:1234") =>
  ({
    agent: "worker-1",
    harness: "codex",
    cwd: "/tmp/work",
    dir,
    endpoint,
    pid: null,
    command: null,
    started: null,
    attempt: null,
    runLog: null,
    stop: null,
  }) satisfies ControlRecord;

test("readControl caches by (mtime, size) and invalidates when modified or removed", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-ctrl-cache-" });
      const dir = yield* controlDir(stateDir, "worker-1");
      const file = path.join(dir, "control.json");
      yield* realFs.makeDirectory(dir, { recursive: true });
      yield* realFs.writeFileString(file, `${asJson(sampleControl(dir, "ws://127.0.0.1:1111"))}\n`);

      let reads = 0;
      const countingFs: FileSystem.FileSystem = {
        ...realFs,
        readFileString: (target, encoding) =>
          Effect.suspend(() => {
            if (target === file) {
              reads += 1;
            }
            return realFs.readFileString(target, encoding);
          }),
      };

      const read = readControl(stateDir, "worker-1").pipe(
        Effect.provideService(FileSystem.FileSystem, countingFs),
      );

      expect((yield* read)?.endpoint).toBe("ws://127.0.0.1:1111");
      expect((yield* read)?.endpoint).toBe("ws://127.0.0.1:1111");
      expect((yield* read)?.endpoint).toBe("ws://127.0.0.1:1111");
      expect(reads).toBe(1);

      yield* realFs.writeFileString(
        file,
        `${asJson(sampleControl(dir, "ws://127.0.0.1:22222"))}\n`,
      );
      expect((yield* read)?.endpoint).toBe("ws://127.0.0.1:22222");
      expect(reads).toBe(2);

      yield* realFs.remove(file);
      expect(yield* read).toBeNull();
      expect(reads).toBe(2);
    }),
  ));

test("readEvents cache lets ranOutSince, stoppedSince, and eventsStatusSince share one file read and invalidates on writeEvent", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-events-cache-" });
      const file = path.join(dir, "events.jsonl");

      let reads = 0;
      const countingFs: FileSystem.FileSystem = {
        ...realFs,
        readFileString: (target, encoding) =>
          Effect.suspend(() => {
            if (target === file) {
              reads += 1;
            }
            return realFs.readFileString(target, encoding);
          }),
      };

      yield* Effect.gen(function* () {
        yield* writeEvent(dir, { session: "s1", kind: "session" });
        yield* writeEvent(dir, { session: "s1", kind: "out", reason: "limit reached" });
        reads = 0;

        expect((yield* ranOutSince(dir, 0))?.why).toBe("limit reached");
        expect(yield* stoppedSince(dir, 0)).toBeNull();
        const both = yield* eventsStatusSince(dir, 0);
        expect(both.ranOut?.why).toBe("limit reached");
        expect(both.stopped).toBeNull();
        expect(reads).toBe(1);

        yield* writeEvent(dir, { session: "s1", kind: "stopped", reason: "fatal error" });
        reads = 0;
        const after = yield* eventsStatusSince(dir, 0);
        expect(after.ranOut?.why).toBe("limit reached");
        expect(after.stopped?.why).toBe("fatal error");
        expect(reads).toBe(1);
      }).pipe(Effect.provideService(FileSystem.FileSystem, countingFs));
    }),
  ));

test("questionsSince caches by (mtime, size) and takeHarnessQuestions throttles redundant polls", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const clock = yield* TestClock.make();
      const stateDir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-q-cache-" });
      const dir = yield* controlDir(stateDir, "worker-1");
      const ctrlFile = path.join(dir, "control.json");
      const qFile = path.join(dir, "questions.jsonl");
      yield* realFs.makeDirectory(dir, { recursive: true });
      yield* realFs.writeFileString(
        ctrlFile,
        `${asJson(sampleControl(dir, "ws://127.0.0.1:9001"))}\n`,
      );

      let qReads = 0;
      const countingFs: FileSystem.FileSystem = {
        ...realFs,
        readFileString: (target, encoding) =>
          Effect.suspend(() => {
            if (target === qFile) {
              qReads += 1;
            }
            return realFs.readFileString(target, encoding);
          }),
      };

      let harnessPolls = 0;
      let harnessQuestions = [
        {
          id: "call-1",
          questions: [
            {
              question: "A or B?",
              options: [{ label: "A" }, { label: "B (Recommended)" }, { label: "C" }],
            },
          ],
        },
      ];
      const ports: CompactionPorts = {
        codex: {
          gate: Effect.void,
          install: () => Effect.succeed({ args: [] }),
          usage: () => Effect.succeed(null),
          request: () => Effect.succeed(null),
          poll: () => Effect.succeed(null),
          questions: () =>
            Effect.sync(() => {
              harnessPolls += 1;
              return harnessQuestions;
            }),
        },
      };

      yield* Effect.gen(function* () {
        yield* takeHarnessQuestions(stateDir, ports, "worker-1");
        expect(harnessPolls).toBe(1);

        yield* takeHarnessQuestions(stateDir, ports, "worker-1");
        yield* takeHarnessQuestions(stateDir, ports, "worker-1");
        expect(harnessPolls).toBe(1);

        qReads = 0;
        expect((yield* questionsSince(dir, 0)).length).toBe(1);
        expect((yield* questionsSince(dir, 0)).length).toBe(1);
        expect(qReads).toBe(1);

        const [first] = yield* questionsSince(dir, 0);
        yield* postUnrepaired(dir, first!);
        expect((yield* questionsSince(dir, 0)).length).toBe(2);
        expect(qReads).toBe(2);

        harnessQuestions = [
          ...harnessQuestions,
          {
            id: "call-2",
            questions: [
              {
                question: "X or Y?",
                options: [{ label: "X (Recommended)" }, { label: "Y" }, { label: "Z" }],
              },
            ],
          },
        ];
        yield* clock.adjust("1500 millis");
        yield* takeHarnessQuestions(stateDir, ports, "worker-1");
        expect(harnessPolls).toBe(2);
        expect((yield* questionsSince(dir, 0)).length).toBe(3);

        yield* realFs.writeFileString(
          ctrlFile,
          `${asJson(sampleControl(dir, "ws://127.0.0.1:90022"))}\n`,
        );
        yield* takeHarnessQuestions(stateDir, ports, "worker-1");
        expect(harnessPolls).toBe(3);
      }).pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(FileSystem.FileSystem, countingFs),
      );
    }),
  ));

test("readEvents waiter interruption exits promptly without looping and leader interruption does not poison sibling waiters", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-events-interrupt-" });
      const file = path.join(dir, "events.jsonl");

      yield* writeEvent(dir, { session: "s1", kind: "session" });
      yield* writeEvent(dir, { session: "s1", kind: "out", reason: "limit reached" });

      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let reads = 0;
      const gatedFs: FileSystem.FileSystem = {
        ...realFs,
        readFileString: (target, encoding) =>
          target === file
            ? Effect.gen(function* () {
                reads += 1;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(gate);
                return yield* realFs.readFileString(target, encoding);
              })
            : realFs.readFileString(target, encoding),
      };

      yield* Effect.gen(function* () {
        const leader = yield* Effect.forkChild(ranOutSince(dir, 0));
        yield* Deferred.await(started);

        const cancelledWaiter = yield* Effect.forkChild(eventsStatusSince(dir, 0));
        const survivingWaiter = yield* Effect.forkChild(stoppedSince(dir, 0));
        yield* Effect.sleep("20 millis");

        yield* Fiber.interrupt(cancelledWaiter).pipe(Effect.timeout("500 millis"));
        expect(Exit.hasInterrupts(yield* Fiber.await(cancelledWaiter))).toBe(true);

        yield* Fiber.interrupt(leader).pipe(Effect.timeout("500 millis"));
        expect(Exit.hasInterrupts(yield* Fiber.await(leader))).toBe(true);

        yield* Deferred.succeed(gate, undefined);
        expect(yield* Fiber.join(survivingWaiter)).toBeNull();
        expect(reads).toBe(1);
      }).pipe(Effect.provideService(FileSystem.FileSystem, gatedFs));
    }),
  ));
