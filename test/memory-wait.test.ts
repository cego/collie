import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Deferred, Effect, Exit, FileSystem, Fiber, Layer, Schema, Scope } from "effect";
import { TestClock } from "effect/testing";
import { hostname } from "node:os";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { writeConfigValue } from "../src/config";
import { laneWaitOf } from "../src/flow";
import {
  holdsBudgetOf,
  MEMORY_WAIT,
  memoryWaitOf,
  waitForMemory,
  waitLine,
} from "../src/memory-wait";
import type { DiskReserve } from "../src/disk";
import { RUNNING_CHECK, RunRecords } from "../src/run-records";
import { EXIT_POLL, hostCheckProcesses, runningChecks } from "../src/check-processes";
import { startedOf, stillRunning } from "../src/processes";
import { until } from "./support/host";
import type { CheckSlot } from "../src/check-slot";

let rig: Rig;

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const log = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readFileString(`${rig.stateDir}/agents/r1/agents.log`)
    .pipe(Effect.orElseSucceed(() => ""));
});

const waiting = (
  asker: string | null = null,
  reserve: DiskReserve = "minimum",
  untilStopped: Effect.Effect<void> = Effect.never,
) =>
  waitForMemory({
    env: rig.pluginEnv(),
    stateDir: rig.stateDir,
    runId: "r1",
    what: "build's agent",
    reserve,
    asker,
    untilStopped,
  });

const bothReserves: ReadonlyArray<DiskReserve> = ["minimum", "disk-intensive"];

const settle = Effect.gen(function* () {
  for (let tries = 0; tries < 50; tries++) {
    yield* TestClock.withLive(Effect.sleep("2 millis"));
  }
});

const onTestClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(TestClock.layer()));

test("a Machine with memory to spare starts at once, leaving no wait behind", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* waiting();
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* log).toBe("");
      }),
    ),
  ));

test("a short Machine holds the start, read again every 15 seconds, until it is not", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2.1);
        const fiber = yield* Effect.forkChild(waiting("r1-build"));
        yield* settle;
        expect((yield* memoryWaitOf("r1"))?.sentence).toBe(
          `waiting for memory on ${hostname()}: 2.1 of 100.0 GB available`,
        );
        expect(yield* holdsBudgetOf("r1", "r1-build")).toBe(true);
        expect(yield* holdsBudgetOf("r1", "r1-review")).toBe(false);
        expect(yield* log).toContain(
          `build's agent: waiting for memory on ${hostname()}: 2.1 of 100.0 GB available`,
        );

        yield* rig.memory(40);
        yield* TestClock.adjust("14 seconds");
        yield* settle;
        expect(fiber.pollUnsafe()).toBeUndefined();

        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true);
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* log).toContain("build's agent: waited 15s for memory");
      }),
    ),
  ));

test("pressure is named in the sentence of a start low memory holds", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2, 90.75);
        const fiber = yield* Effect.forkChild(waiting());
        yield* settle;
        expect((yield* memoryWaitOf("r1"))?.sentence).toBe(
          `waiting for memory on ${hostname()}: 2.0 of 100.0 GB available, pressure 90.8`,
        );
        yield* Fiber.interrupt(fiber);
      }),
    ),
  ));

test("setting memory_hold to 0 releases a waiting start within one read", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2);
        const fiber = yield* Effect.forkChild(waiting());
        yield* settle;
        yield* writeConfigValue(rig.userDir, "memory_hold", 0);
        yield* TestClock.adjust("15 seconds");
        yield* settle;
        expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true);
      }),
    ),
  ));

test("a stop ends the wait, and the Run's log says it was stopped", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2);
        const fiber = yield* Effect.forkChild(waiting());
        yield* settle;
        yield* TestClock.adjust("30 seconds");
        yield* settle;
        yield* Fiber.interrupt(fiber);
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* log).toContain("build's agent: stopped after waiting 30s for memory");
      }),
    ),
  ));

test("a stop that lands as memory frees still stops the start", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2);
        let stop = false;
        const fiber = yield* Effect.forkChild(
          waitForMemory({
            env: rig.pluginEnv(),
            stateDir: rig.stateDir,
            runId: "r1",
            what: "build's agent",
            reserve: "minimum",
            // WARNING: the stop lands while memory is read, so memory is seen free before the stop is.
            stopped: Effect.suspend(() =>
              stop
                ? TestClock.withLive(Effect.sleep("100 millis")).pipe(Effect.as(true))
                : Effect.succeed(false),
            ),
            untilStopped: Effect.never,
          }),
        );
        yield* settle;
        yield* TestClock.adjust("14500 millis");
        yield* settle;
        yield* rig.memory(40);
        stop = true;
        yield* TestClock.adjust("500 millis");
        expect(yield* Fiber.join(fiber)).toBe("stopped");
        expect(yield* log).toContain("build's agent: stopped after waiting 15s for memory");
      }),
    ),
  ));

test("a wait whose host died, reading nothing for three of its periods, is no longer shown or held", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* (yield* RunRecords).setControl(
          MEMORY_WAIT,
          "r1",
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            what: "build's agent",
            sentence: "waiting for memory on vm-mk: 2.0 of 100.0 GB available",
            since: 0,
            read: 0,
            every: 15_000,
            asker: "r1-build",
          }).pipe(Effect.orDie),
          "0-1.json",
        );
        expect(yield* memoryWaitOf("r1")).not.toBeNull();
        yield* TestClock.adjust("46 seconds");
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* holdsBudgetOf("r1", "r1-build")).toBe(false);
      }),
    ),
  ));

test("a live wait reads again within its period, so it stays shown however long it waits", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.memory(2);
        const fiber = yield* Effect.forkChild(waiting());
        yield* settle;
        for (let period = 0; period < 4; period++) {
          yield* TestClock.adjust("15 seconds");
          yield* settle;
        }
        expect(yield* memoryWaitOf("r1")).not.toBeNull();
        yield* Fiber.interrupt(fiber);
      }),
    ),
  ));

const returned = <A, E>(fiber: Fiber.Fiber<A, E>) => {
  const exit = fiber.pollUnsafe();
  return exit !== undefined && Exit.isSuccess(exit) ? exit.value : exit;
};

test("a large volume with tens of GiB free starts a launch and a Check pass at once, however small its share", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.disk(27.6, 290);
        for (const reserve of bothReserves) {
          const fiber = yield* Effect.forkChild(waiting(null, reserve));
          yield* settle;
          expect(returned(fiber)).toBe("free");
        }
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* log).toBe("");
      }),
    ),
  ));

test("with 7 GiB free a launch starts at once and a Check pass waits for disk", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.disk(7);
        const launch = yield* Effect.forkChild(waiting(null, "minimum"));
        yield* settle;
        expect(returned(launch)).toBe("free");
        expect(yield* memoryWaitOf("r1")).toBeNull();

        const check = yield* Effect.forkChild(waiting(null, "disk-intensive"));
        yield* settle;
        expect(returned(check)).toBeUndefined();
        const wait = yield* memoryWaitOf("r1");
        expect(wait === null ? null : waitLine(wait)).toBe(
          `Short of disk on ${hostname()}, waiting for space: / has 7.0 GiB free (7%).`,
        );
        yield* Fiber.interrupt(check);
      }),
    ),
  ));

test("a depleted volume holds every start, saying so on the card, and a stop ends the wait", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.disk(2, 290);
        for (const reserve of bothReserves) {
          const stop = yield* Deferred.make<void>();
          const fiber = yield* Effect.forkChild(waiting(null, reserve, Deferred.await(stop)));
          yield* settle;
          const wait = yield* memoryWaitOf("r1");
          expect(wait === null ? null : waitLine(wait)).toBe(
            `Short of disk on ${hostname()}, waiting for space: / has 2.0 GiB free (0%).`,
          );

          yield* TestClock.adjust("15 seconds");
          yield* settle;
          yield* Deferred.succeed(stop, undefined);
          expect(yield* Fiber.join(fiber)).toBe("stopped");
          expect(yield* memoryWaitOf("r1")).toBeNull();
        }
        expect(yield* log).toContain("build's agent: stopped after waiting 15s for disk");
      }),
    ),
  ));

test("a start held for disk goes ahead at the next read once space frees", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* rig.disk(2, 290);
        const fiber = yield* Effect.forkChild(waiting(null, "disk-intensive"));
        yield* settle;
        expect(yield* memoryWaitOf("r1")).not.toBeNull();

        yield* rig.disk(40, 290);
        yield* TestClock.adjust("14 seconds");
        yield* settle;
        expect(fiber.pollUnsafe()).toBeUndefined();

        yield* TestClock.adjust("1 second");
        yield* settle;
        expect(yield* Fiber.join(fiber)).toBe("waited");
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* log).toContain("build's agent: waited 15s for disk");
      }),
    ),
  ));

const runningCheck = (id: string) =>
  RunRecords.use((records) => records.setControl(RUNNING_CHECK, "", "{}", id, "r0"));
const endedCheck = (id: string) =>
  RunRecords.use((records) => records.setControl(RUNNING_CHECK, "", null, id, "r0"));

const forSlot = (
  scope: Scope.Scope,
  asker: string | null = null,
  slot: CheckSlot = { recorded: null, admit: null },
  untilStopped: Effect.Effect<void> = Effect.never,
) =>
  waitForMemory({
    env: rig.pluginEnv({ COLLIE_CGROUP: rig.root }),
    stateDir: rig.stateDir,
    runId: "r1",
    what: "verify",
    reserve: "minimum",
    asker,
    checkSlot: { scope, slot },
    untilStopped,
  });

const loadOn = (cores: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${rig.procDir}/self`);
    yield* fs.writeFileString(`${rig.procDir}/self/status`, `Cpus_allowed_list: 0-${cores - 1}\n`);
    yield* writeConfigValue(rig.userDir, "check_concurrency", 1);
    return (one: number) => fs.writeFileString(`${rig.procDir}/loadavg`, `${one} 8 9\n`);
  });

for (const { cores, cpuMax, hold, below, at, above } of [
  { cores: 25, hold: 1.1, below: 27.49, at: 27.5, above: 27.51 },
  { cores: 24, hold: 1.1, below: 26.39, at: 26.4, above: 26.41 },
  { cores: 2.2, cpuMax: "220000 100000", below: 3.29, at: 3.3, above: 3.31 },
  { cores: 5 / 3, cpuMax: "100000 60000", below: 2.49, at: 2.5, above: 2.51 },
]) {
  test(`a Check waits at and above a decimal CPU threshold on ${cores} cores`, () =>
    runEffect(
      Effect.gen(function* () {
        const load = yield* loadOn(Math.ceil(cores));
        if (cpuMax !== undefined) {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(`${rig.procDir}/self/cgroup`, "0::/\n");
          yield* fs.writeFileString(`${rig.root}/cpu.max`, `${cpuMax}\n`);
        }
        if (hold !== undefined) {
          yield* writeConfigValue(rig.userDir, "cpu_hold", hold);
        }
        const admission = Effect.scoped(
          Effect.flatMap(Effect.scope, (scope) => forSlot(scope, null, undefined, Effect.void)),
        );
        yield* load(below);
        expect(yield* admission).toBe("free");
        yield* load(at);
        expect(yield* admission).toBe("stopped");
        yield* load(above);
        expect(yield* admission).toBe("stopped");
      }),
    ));
}

for (const end of ["load drops", "cpu_hold is off", "the Run stops"]) {
  test(`a CPU wait leaves the slot free until ${end}`, () =>
    runEffect(
      onTestClock(
        Effect.gen(function* () {
          const load = yield* loadOn(4);
          yield* load(5);
          yield* writeConfigValue(rig.userDir, "cpu_hold", 1.25);
          const stop = yield* Deferred.make<void>();
          const scope = yield* Effect.scope;
          const fiber = yield* Effect.forkChild(
            forSlot(scope, "build", undefined, Deferred.await(stop)),
          );
          yield* TestClock.testClockWith((clock) =>
            clock.withLive(
              until(
                () => Effect.sync(() => clock.stateUnsafe().sleeps.length),
                (count) => count > 0 || fiber.pollUnsafe() !== undefined,
              ),
            ),
          );
          expect((yield* memoryWaitOf("r1"))?.sentence).toBe(
            `waiting for CPU on ${hostname()}: load 5 on 4 cores`,
          );
          expect(yield* holdsBudgetOf("r1", "build")).toBe(true);
          if (end === "the Run stops") {
            yield* Deferred.succeed(stop, undefined);
            expect(yield* Fiber.join(fiber)).toBe("stopped");
            expect(yield* log).toMatch(/verify: stopped after waiting \S+ for CPU/);
          } else {
            if (end === "cpu_hold is off") {
              yield* writeConfigValue(rig.userDir, "cpu_hold", "off");
            } else {
              yield* load(4.99);
            }
            expect(yield* Effect.scoped(Effect.flatMap(Effect.scope, forSlot))).toBe("free");
            yield* TestClock.adjust("14 seconds");
            expect(fiber.pollUnsafe()).toBeUndefined();
            yield* TestClock.adjust("1 second");
            expect(yield* Fiber.join(fiber)).toBe("waited");
            expect(yield* log).toContain("verify: waited 15s for CPU");
          }
          expect(yield* memoryWaitOf("r1")).toBeNull();
        }).pipe(Effect.scoped),
      ),
    ));
}

test("a Check that gets to the front of the queue under load reports its new wait", () =>
  runEffect(
    Effect.gen(function* () {
      const load = yield* loadOn(4);
      yield* load(9);
      const scope = yield* Scope.make();
      yield* writeConfigValue(rig.userDir, "cpu_hold", "off");
      expect(yield* forSlot(scope)).toBe("free");
      yield* writeConfigValue(rig.userDir, "cpu_hold", 1.5);
      const next = yield* Effect.forkChild(forSlot(yield* Effect.scope));
      yield* until(
        () => memoryWaitOf("r1"),
        (one) => one?.slot === true,
      );
      yield* Scope.close(scope, Exit.void);
      const wait = yield* until(
        () => memoryWaitOf("r1"),
        (one) => one?.cpu === true,
      );
      expect(wait?.sentence).toBe(`waiting for CPU on ${hostname()}: load 9 on 4 cores`);
      yield* Fiber.interrupt(next);
      expect(yield* log).toContain(`verify: waiting for CPU on ${hostname()}: load 9 on 4 cores`);
      expect(
        laneWaitOf({
          memory: wait,
          machine: hostname(),
          proposals: 0,
          blocked: false,
          parked: null,
          heldBy: null,
          usage: null,
          check: null,
          awaiting: false,
          sleeping: false,
          now: 0,
        })?.said,
      ).toBe(`Waiting for CPU on ${hostname()}`);
    }),
  ));

test("a Check over check_concurrency waits for a slot, saying how many run, until one ends", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* writeConfigValue(rig.userDir, "check_concurrency", 2);
        yield* runningCheck("one");
        yield* runningCheck("two");
        const slot = yield* Scope.make();
        const fiber = yield* Effect.forkChild(forSlot(slot, "r1-build"));
        yield* settle;
        const wait = yield* memoryWaitOf("r1");
        expect(wait === null ? null : waitLine(wait)).toBe(
          `Waiting for a Check slot on ${hostname()}: 2 running.`,
        );
        expect(yield* holdsBudgetOf("r1", "r1-build")).toBe(true);
        expect(
          yield* waitForMemory({
            env: rig.pluginEnv(),
            stateDir: rig.stateDir,
            runId: "r2",
            what: "an agent",
            reserve: "minimum",
            untilStopped: Effect.never,
          }),
        ).toBe("free");

        yield* endedCheck("one");
        yield* TestClock.adjust("15 seconds");
        yield* settle;
        expect(yield* Fiber.join(fiber)).toBe("waited");
        expect(yield* memoryWaitOf("r1")).toBeNull();
        expect(yield* log).toContain("verify: waited 15s for a Check slot");
        yield* Scope.close(slot, Exit.void);
      }),
    ),
  ));

test("Checks that start together take the free slots and no more, and a closed slot lets the next in", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* writeConfigValue(rig.userDir, "check_concurrency", 2);
        const slots = [yield* Scope.make(), yield* Scope.make(), yield* Scope.make()];
        const fibers = yield* Effect.forEach(slots, (slot) => Effect.forkChild(forSlot(slot)));
        yield* settle;
        const ended = Arr.filter(fibers, (fiber) => fiber.pollUnsafe() !== undefined);
        expect(ended).toHaveLength(2);
        expect((yield* memoryWaitOf("r1"))?.sentence).toBe(
          `waiting for a Check slot on ${hostname()}: 2 running`,
        );

        yield* Scope.close(slots[fibers.indexOf(ended[0]!)]!, Exit.void);
        yield* settle;
        expect(Arr.every(fibers, (fiber) => fiber.pollUnsafe() !== undefined)).toBe(true);
        expect(yield* memoryWaitOf("r1")).toBeNull();
        for (const slot of slots) {
          yield* Scope.close(slot, Exit.void);
        }
      }),
    ),
  ));

test("a Check kept across a handover and one just admitted fill the cap together, and the admitted one is counted once its record is written", () =>
  runEffect(
    onTestClock(
      Effect.gen(function* () {
        yield* writeConfigValue(rig.userDir, "check_concurrency", 2);
        yield* runningCheck("kept");
        const admitted: CheckSlot = { recorded: null, admit: null };
        const scopes = [yield* Scope.make(), yield* Scope.make()];
        expect(yield* forSlot(scopes[0]!, null, admitted)).toBe("free");
        const fiber = yield* Effect.forkChild(forSlot(scopes[1]!));
        yield* settle;
        expect((yield* memoryWaitOf("r1"))?.sentence).toBe(
          `waiting for a Check slot on ${hostname()}: 2 running`,
        );

        admitted.recorded = "admitted";
        yield* runningCheck("admitted");
        yield* endedCheck("kept");
        yield* TestClock.adjust("15 seconds");
        yield* settle;
        expect(yield* Fiber.join(fiber)).toBe("waited");
        for (const scope of scopes) {
          yield* Scope.close(scope, Exit.void);
        }
      }),
    ),
  ));

const handedOverCheck = (
  child: "carrying its marker" | "without its marker" | "none",
  kill?: Parameters<typeof hostCheckProcesses>[0]["kill"],
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const notes = `${rig.root}/notes`;
    const check = `${rig.root}/leaves-a-child`;
    const env = child === "without its marker" ? "env -i PATH=/usr/bin:/bin " : "";
    yield* fs.makeDirectory(notes, { recursive: true });
    yield* fs.writeFileString(
      check,
      Arr.join("\n")([
        "#!/bin/sh",
        child === "none"
          ? ""
          : `${env}sh -c 'echo $$ >"$1/child"; while [ ! -f "$1/gone" ]; do sleep 0.05; done' sh "$1" >/dev/null 2>&1 &`,
        'while [ ! -f "$1/release" ]; do sleep 0.05; done',
        "",
      ]),
    );
    yield* fs.chmod(check, 0o755);
    yield* Effect.addFinalizer(() =>
      Effect.all([
        fs.writeFileString(`${notes}/release`, ""),
        fs.writeFileString(`${notes}/gone`, ""),
      ]).pipe(Effect.ignore),
    );
    yield* writeConfigValue(rig.userDir, "check_concurrency", 1);
    const host = (handedOver?: Parameters<typeof hostCheckProcesses>[0]["handedOver"]) =>
      hostCheckProcesses({
        dir: rig.stateDir,
        installation: `memory-wait-test-${process.pid}`,
        sweep: false,
        supervisor: [process.execPath, new URL("../src/main.ts", import.meta.url).pathname],
        ...(handedOver !== undefined && { handedOver }),
        ...(kill !== undefined && { kill }),
      });
    const first = yield* host();
    const before = yield* Effect.forkChild(
      Effect.scoped(
        first
          .run(
            { run: "r0", name: "unit", by: "collie" },
            { executable: check, argv: [notes], cwd: notes },
          )
          .pipe(Effect.flatMap((running) => running.exit)),
      ),
    );
    const [record] = yield* until(
      () => runningChecks,
      (rows) => rows.length === 1,
    );
    const childProcess =
      child === "none"
        ? null
        : yield* until(
            () => fs.readFileString(`${notes}/child`).pipe(Effect.orElseSucceed(() => "")),
            (text) => text !== "",
          ).pipe(
            Effect.flatMap((text) =>
              Effect.map(startedOf(Number(text)), (started) => ({
                pid: Number(text),
                started: started ?? "",
              })),
            ),
          );
    const handed = { host: record!.host, checks: yield* first.handOver };
    yield* Fiber.interrupt(before);
    const reads = yield* Layer.build(TestClock.layer());
    const second = yield* host(handed).pipe(Effect.provideContext(reads));
    const waiter = yield* Effect.forkChild(forSlot(yield* Scope.make()));
    yield* until(
      () => memoryWaitOf("r1"),
      (wait) => wait !== null,
    );
    return {
      record: record!,
      second,
      waiter,
      reads,
      read: TestClock.adjust(EXIT_POLL).pipe(
        Effect.provideContext(reads),
        Effect.andThen(Effect.sleep("300 millis")),
      ),
      release: fs.writeFileString(`${notes}/release`, "").pipe(
        Effect.andThen(
          until(
            () => stillRunning(record!.leader),
            (running) => !running,
          ),
        ),
      ),
      childGone: fs.writeFileString(`${notes}/gone`, "").pipe(
        Effect.andThen(
          childProcess === null
            ? Effect.void
            : until(
                () => stillRunning(childProcess),
                (running) => !running,
              ),
        ),
      ),
    };
  });

for (const child of ["carrying its marker", "without its marker"] as const) {
  test.skipIf(process.platform !== "linux")(
    `a handed-over Check whose own process exited keeps its slot while a process of its group ${child} runs, and frees it on the first read after that is gone`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { record, waiter, read, release, childGone } = yield* handedOverCheck(child);
          yield* release;
          yield* read;
          yield* read;
          expect(waiter.pollUnsafe()).toBeUndefined();
          expect(Arr.map(yield* runningChecks, (one) => one.id)).toEqual([record.id]);

          yield* childGone;
          yield* read;
          expect(yield* Fiber.join(waiter).pipe(Effect.timeout("5 seconds"))).toBe("waited");
          expect(yield* runningChecks).toEqual([]);
        }).pipe(Effect.scoped),
      ),
  );
}

for (const child of ["without its marker", "none"] as const) {
  test.skipIf(process.platform !== "linux")(
    `a handed-over Check its replay claims and collects, leaving ${child === "none" ? "no process" : "a process of its group without its marker"}, frees its slot on the first read after its whole group is gone`,
    () =>
      runEffect(
        Effect.gen(function* () {
          const { record, second, waiter, reads, read, release, childGone } =
            yield* handedOverCheck(child);
          const collected = yield* Effect.forkChild(
            Effect.scoped(
              second
                .claim(record.id)
                .pipe(
                  Effect.flatMap((running) =>
                    running === null ? Effect.die("not taken over") : running.exit,
                  ),
                ),
            ).pipe(Effect.provideContext(reads)),
          );
          yield* release;
          yield* read;
          expect(yield* Fiber.join(collected)).toBe(0);
          if (child !== "none") {
            yield* read;
            expect(waiter.pollUnsafe()).toBeUndefined();
            expect(Arr.map(yield* runningChecks, (one) => one.id)).toEqual([record.id]);
            yield* childGone;
            yield* read;
          }
          expect(yield* Fiber.join(waiter).pipe(Effect.timeout("5 seconds"))).toBe("waited");
          expect(yield* runningChecks).toEqual([]);
        }).pipe(Effect.scoped),
      ),
  );
}

test.skipIf(process.platform !== "linux")(
  "a claimed handed-over Check whose marked child outlives its ending frees its slot on the first read after that child is gone",
  () =>
    runEffect(
      Effect.gen(function* () {
        const { record, second, waiter, reads, read, release, childGone } = yield* handedOverCheck(
          "carrying its marker",
          () => undefined,
        );
        const collected = yield* Effect.forkChild(
          Effect.scoped(
            second
              .claim(record.id)
              .pipe(
                Effect.flatMap((running) =>
                  running === null ? Effect.die("not taken over") : running.exit,
                ),
              ),
          ).pipe(Effect.provideContext(reads)),
        );
        yield* release;
        for (let reads = 0; reads < 20 && collected.pollUnsafe() === undefined; reads++) {
          yield* read;
        }
        expect(yield* Fiber.join(collected)).toBe(0);
        yield* read;
        expect(waiter.pollUnsafe()).toBeUndefined();
        expect(Arr.map(yield* runningChecks, (one) => one.id)).toEqual([record.id]);

        yield* childGone;
        yield* read;
        expect(yield* Fiber.join(waiter).pipe(Effect.timeout("5 seconds"))).toBe("waited");
        expect(yield* runningChecks).toEqual([]);
      }).pipe(Effect.scoped),
    ),
);
