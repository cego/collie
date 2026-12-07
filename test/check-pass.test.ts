import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Path } from "effect";
import { ConfigProvider, Effect, Exit, Fiber, FileSystem, Layer } from "effect";
import * as Str from "effect/String";
import type { ChildProcessSpawner } from "effect/process";
import { Host } from "../src/sdk";
import { evidenceDir, foundationLayer, runDir, STOP } from "../src/engine";
import { Store } from "../src/store";
import { appendVerification, collect, readVerifications, verifyingOf } from "../src/verify";
import { updateApproved } from "../src/verify-spec";
import { memoryWaitOf, waitLine } from "../src/memory-wait";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { recordsAt, runFacts } from "./support/records";
import { baseTreesDir } from "../src/base-tree";
import { measurementTreesSweeper, sweep } from "../src/cleanup";
import { RunRecords } from "../src/run-records";
import { CheckProcesses, hostCheckProcesses, runningChecks } from "../src/check-processes";
import type { HandedOver } from "../src/check-processes";
import { writeConfigValue } from "../src/config";
import { until } from "./support/host";

let rig: Rig;
let dir: string;
let tool: string;
const runId = "r-once";

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      const fs = yield* FileSystem.FileSystem;
      dir = `${rig.root}/host`;
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.makeDirectory(rig.projectDir, { recursive: true });
      for (const args of [
        ["init", "-q"],
        ["config", "user.email", "t@example.com"],
        ["config", "user.name", "t"],
      ]) {
        yield* exec(["git", ...args], { cwd: rig.projectDir });
      }
      yield* fs.writeFileString(`${rig.projectDir}/thing.ts`, "export const one = 1;\n");
      yield* exec(["git", "add", "-A"], { cwd: rig.projectDir });
      yield* exec(["git", "commit", "-qm", "first"], { cwd: rig.projectDir });
      tool = `${rig.root}/unit`;
      yield* fs.writeFileString(tool, `#!/bin/sh\n[ ! -f ${rig.root}/red ]\n`);
      yield* fs.chmod(tool, 0o755);
      yield* fs.makeDirectory(evidenceDir(dir, runId), { recursive: true });
      yield* updateApproved(evidenceDir(dir, runId), () => [
        { name: "unit", executable: tool, argv: [], cwd: "." },
      ]).pipe(Effect.provide(recordsAt(dir)));
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const agentRan = (argv: ReadonlyArray<string> = [], expect: "pass" | "fail" = "pass") =>
  collect(evidenceDir(dir, runId), {
    run: runId,
    name: "mine",
    executable: tool,
    argv,
    cwd: rig.projectDir,
    by: "agent",
    expect,
  }).pipe(Effect.orDie);

const journal = () =>
  readVerifications(evidenceDir(dir, runId)).pipe(Effect.provide(recordsAt(dir)), Effect.orDie);

const gate = <A>(
  before: Effect.Effect<
    A,
    never,
    | FileSystem.FileSystem
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
    | Store
    | Host
    | RunRecords
  >,
  asked: { readonly pass?: "gate"; readonly expect?: "fail" } = { pass: "gate" },
) =>
  Effect.gen(function* () {
    yield* (yield* Store).admit({
      request: `req-${runId}`,
      run: runId,
      workflow: "proof",
      project: rig.projectDir,
      input: {},
      provenance: {},
      options: {},
      generation: "proof@1",
      execution: `execution-${runId}`,
      task: null,
      parent: null,
    });
    const earlier = yield* before;
    const host = yield* Host;
    const ran = yield* host
      .verify({ runId, name: "unit", cwd: rig.projectDir, ...asked })
      .pipe(Effect.orDie);
    return { earlier, ran };
  }).pipe(
    Effect.provide(foundationLayer({ dir, userDir: rig.userDir })),
    Effect.scoped,
    Effect.orDie,
  );

const ranAgain = (got: { readonly ran: { readonly id: string; readonly by: string } }) =>
  Effect.gen(function* () {
    expect(got.ran.by).toBe("collie");
    expect((yield* journal()).at(-1)?.id).toBe(got.ran.id);
  });

test("the gate answers with an agent's pass of exactly its command on this tree, and runs nothing", () =>
  runEffect(
    Effect.gen(function* () {
      const got = yield* gate(agentRan());
      expect(got.ran.id).toBe(got.earlier.id);
      expect(yield* journal()).toHaveLength(1);
      const log = yield* (yield* FileSystem.FileSystem).readFileString(
        `${runDir(dir, runId)}/log.txt`,
      );
      expect(log).toContain(`gate: unit relies on verification ${got.earlier.id}`);
    }),
  ));

test("a pass with another argument is not the check's, so the gate runs it", () =>
  runEffect(gate(agentRan(["--bail"])).pipe(Effect.flatMap(ranAgain))));

test("a pass collected in another environment is not relied on", () =>
  runEffect(
    gate(
      agentRan().pipe(
        Effect.tap((passed) =>
          appendVerification(evidenceDir(dir, runId), {
            ...passed,
            id: "elsewhere",
            environment: "another toolchain",
          }).pipe(Effect.orDie),
        ),
      ),
    ).pipe(Effect.flatMap(ranAgain)),
  ));

test("a pass recorded before this host started is not relied on", () =>
  runEffect(
    Effect.gen(function* () {
      yield* agentRan().pipe(Effect.provide(recordsAt(dir)));
      yield* ranAgain(yield* gate(Effect.void));
    }),
  ));

test("a verification expecting a failure always runs", () =>
  runEffect(
    Effect.gen(function* () {
      const got = yield* gate(agentRan(), { expect: "fail" });
      expect(got.ran.expect).toBe("fail");
      yield* ranAgain(got);
    }),
  ));

test("where the latest record of that command on this tree failed, the gate runs it again", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const red = `${rig.root}/red`;
      const got = yield* gate(
        Effect.gen(function* () {
          yield* agentRan();
          yield* fs.writeFileString(red, "").pipe(Effect.orDie);
          const failed = yield* agentRan();
          yield* fs.remove(red).pipe(Effect.orDie);
          return failed;
        }),
      );
      expect(got.earlier.result).toBe("fail");
      expect(got.ran.result).toBe("pass");
      yield* ranAgain(got);
    }),
  ));

const gateOnRig = <A>(
  before: Parameters<typeof gate<A>>[0],
  asked?: Parameters<typeof gate<A>>[1],
) =>
  gate(before, asked).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ ...rig.env(), COLLIE_MEMORY_EVERY: "50 millis" }),
      ),
    ),
  );

const waitingFor = () => memoryWaitOf(runId);

test("a Check pass waits while its Machine is short of memory, runs nothing meanwhile, then runs", () =>
  runEffect(
    Effect.gen(function* () {
      let ranWhileWaiting = -1;
      const freeOnceWaiting = Effect.gen(function* () {
        while ((yield* waitingFor()) === null) {
          yield* Effect.sleep("20 millis");
        }
        ranWhileWaiting = (yield* journal()).length;
        yield* rig.memory(50).pipe(Effect.orDie);
      });
      const got = yield* gateOnRig(
        Effect.gen(function* () {
          yield* rig.memory(2).pipe(Effect.orDie);
          yield* Effect.forkChild(freeOnceWaiting);
        }),
      );
      expect(ranWhileWaiting).toBe(0);
      yield* ranAgain(got);
      expect(yield* waitingFor()).toBeNull();
      const log = yield* (yield* FileSystem.FileSystem).readFileString(
        `${rig.root}/host/agents/${runId}/agents.log`,
      );
      expect(log).toContain("gate: unit: waiting for memory on ");
      expect(log).toMatch(/gate: unit: waited \S+ for memory/);
    }),
  ));

test("a stop of a Run whose Check pass waits for memory runs nothing, however soon memory frees", () =>
  runEffect(
    Effect.gen(function* () {
      const stopOnceWaiting = Effect.gen(function* () {
        while ((yield* waitingFor()) === null) {
          yield* Effect.sleep("20 millis");
        }
        yield* RunRecords.use((records) => records.setControl(STOP, runId, "2026-09-14T10:00:00Z"));
        yield* rig.memory(50).pipe(Effect.orDie);
      });
      const got = yield* gateOnRig(
        Effect.gen(function* () {
          yield* rig.memory(2).pipe(Effect.orDie);
          yield* Effect.forkChild(stopOnceWaiting);
        }),
      ).pipe(Effect.exit);
      expect(Exit.isFailure(got)).toBe(true);
      expect(yield* journal()).toHaveLength(0);
      expect(yield* waitingFor()).toBeNull();
    }),
  ));

test("a Check pass waits for disk with 7 GiB free, the room an agent's launch still has, then runs once space frees", () =>
  runEffect(
    Effect.gen(function* () {
      let ranWhileWaiting = -1;
      let said: string | null = null;
      const freeOnceWaiting = Effect.gen(function* () {
        for (;;) {
          const wait = yield* waitingFor();
          if (wait !== null) {
            said = waitLine(wait);
            break;
          }
          yield* Effect.sleep("20 millis");
        }
        ranWhileWaiting = (yield* journal()).length;
        yield* rig.disk(50).pipe(Effect.orDie);
      });
      const got = yield* gateOnRig(
        Effect.gen(function* () {
          yield* rig.disk(7).pipe(Effect.orDie);
          yield* Effect.forkChild(freeOnceWaiting);
        }),
      );
      expect(said).toMatch(/^Short of disk on .*: \/ has 7\.0 GiB free \(7%\)\.$/);
      expect(ranWhileWaiting).toBe(0);
      yield* ranAgain(got);
    }),
  ));

test("a gate answered from an agent's pass on the same tree does not wait for memory", () =>
  runEffect(
    Effect.gen(function* () {
      const got = yield* gateOnRig(
        Effect.gen(function* () {
          const passed = yield* agentRan();
          yield* rig.memory(2).pipe(Effect.orDie);
          return passed;
        }),
      );
      expect(got.ran.id).toBe(got.earlier.id);
      expect(yield* waitingFor()).toBeNull();
    }),
  ));

test("the gate relies on an agent's isolated pass on its unmoved start tree, and the checkout goes once the Run ends", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* updateApproved(evidenceDir(dir, runId), () => [
        { name: "unit", executable: tool, argv: [], cwd: ".", isolated: true },
      ]).pipe(Effect.provide(recordsAt(dir)));
      const got = yield* gate(
        collect(evidenceDir(dir, runId), {
          run: runId,
          name: "mine",
          executable: tool,
          argv: [],
          cwd: rig.projectDir,
          by: "agent",
          isolated: { checkouts: baseTreesDir(dir, runId) },
        }).pipe(Effect.orDie),
      );
      const checkout = got.earlier.isolated?.checkout;
      expect(checkout).toBeDefined();
      expect(got.ran.id).toBe(got.earlier.id);
      expect(yield* journal()).toHaveLength(1);
      expect(yield* fs.exists(checkout!)).toBe(true);

      yield* sweep(
        [measurementTreesSweeper(dir, [runFacts({ id: runId, state: "succeeded" })])],
        dir,
        "host",
      );
      expect(yield* fs.exists(checkout!)).toBe(false);
    }),
  ));

test("at the Check cap, a replayed gate claims the Check its host took over rather than waiting for a slot", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const release = `${rig.root}/release`;
      const held = `${rig.root}/held`;
      yield* fs
        .writeFileString(held, `#!/bin/sh\nwhile [ ! -f ${release} ]; do sleep 0.05; done\n`)
        .pipe(Effect.orDie);
      yield* fs.chmod(held, 0o755).pipe(Effect.orDie);
      yield* updateApproved(evidenceDir(dir, runId), () => [
        { name: "unit", executable: held, argv: [], cwd: "." },
      ]).pipe(Effect.provide(recordsAt(dir)));
      yield* writeConfigValue(rig.userDir, "check_concurrency", 1).pipe(Effect.orDie);
      const records = yield* Layer.build(recordsAt(dir));
      const host = (handedOver?: HandedOver) =>
        hostCheckProcesses({
          dir,
          installation: "test-install",
          sweep: false,
          supervisor: [process.execPath, new URL("../src/main.ts", import.meta.url).pathname],
          ...(handedOver !== undefined && { handedOver }),
        }).pipe(Effect.provideContext(records));
      const first = yield* host();
      const before = yield* Effect.forkChild(
        gateOnRig(Effect.void).pipe(Effect.provideService(CheckProcesses, first)),
      );
      const [running] = yield* until(
        () => runningChecks.pipe(Effect.provide(recordsAt(dir))),
        (rows) => rows.length === 1,
      );
      const handed = { host: running!.host, checks: yield* first.handOver };
      yield* Fiber.interrupt(before);
      const second = yield* host(handed);
      expect(yield* second.takenOver).toHaveLength(1);

      const replay = yield* Effect.forkChild(
        gateOnRig(Effect.void).pipe(Effect.provideService(CheckProcesses, second)),
      );
      yield* fs.writeFileString(release, "").pipe(Effect.orDie);
      const got = yield* Fiber.join(replay).pipe(Effect.timeout("20 seconds"), Effect.orDie);
      expect(got.ran.result).toBe("pass");
      expect(yield* journal()).toHaveLength(1);
      const log = yield* fs
        .readFileString(`${dir}/agents/${runId}/agents.log`)
        .pipe(Effect.orElseSucceed(() => ""));
      expect(log).not.toContain("waiting for a Check slot");
    }).pipe(Effect.scoped),
  ));

test("at the Check cap, a replay whose Check no longer matches the one handed over waits for a slot", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const release = `${rig.root}/release`;
      const held = `${rig.root}/held`;
      yield* fs
        .writeFileString(held, `#!/bin/sh\nwhile [ ! -f ${release} ]; do sleep 0.05; done\n`)
        .pipe(Effect.orDie);
      yield* fs.chmod(held, 0o755).pipe(Effect.orDie);
      yield* Effect.addFinalizer(() => fs.writeFileString(release, "").pipe(Effect.ignore));
      yield* updateApproved(evidenceDir(dir, runId), () => [
        { name: "unit", executable: held, argv: [], cwd: "." },
      ]).pipe(Effect.provide(recordsAt(dir)));
      yield* writeConfigValue(rig.userDir, "check_concurrency", 1).pipe(Effect.orDie);
      const records = yield* Layer.build(recordsAt(dir));
      const host = (handedOver?: HandedOver) =>
        hostCheckProcesses({
          dir,
          installation: "test-install",
          sweep: false,
          supervisor: [process.execPath, new URL("../src/main.ts", import.meta.url).pathname],
          ...(handedOver !== undefined && { handedOver }),
        }).pipe(Effect.provideContext(records));
      const first = yield* host();
      const before = yield* Effect.forkChild(
        gateOnRig(Effect.void).pipe(Effect.provideService(CheckProcesses, first)),
      );
      const [running] = yield* until(
        () => runningChecks.pipe(Effect.provide(recordsAt(dir))),
        (rows) => rows.length === 1,
      );
      const handed = { host: running!.host, checks: yield* first.handOver };
      yield* Fiber.interrupt(before);
      const second = yield* host(handed);
      yield* updateApproved(evidenceDir(dir, runId), () => [
        { name: "unit", executable: "/bin/true", argv: [], cwd: "." },
      ]).pipe(Effect.provide(recordsAt(dir)));

      const replay = yield* Effect.forkChild(
        gateOnRig(Effect.void).pipe(Effect.provideService(CheckProcesses, second)),
      );
      yield* until(
        () =>
          fs
            .readFileString(`${dir}/agents/${runId}/agents.log`)
            .pipe(Effect.orElseSucceed(() => "")),
        Str.includes("waiting for a Check slot"),
      );
      expect(yield* journal()).toHaveLength(0);
      expect(yield* second.takenOver).toHaveLength(1);
      expect(yield* verifyingOf(runId).pipe(Effect.provideContext(records))).toBeNull();

      yield* fs.writeFileString(release, "").pipe(Effect.orDie);
      const got = yield* Fiber.join(replay).pipe(Effect.timeout("30 seconds"), Effect.orDie);
      expect(got.ran.result).toBe("pass");
      expect(yield* journal()).toHaveLength(1);
    }).pipe(Effect.scoped),
  ));
