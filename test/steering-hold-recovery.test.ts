import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Layer } from "effect";
import type { Scope } from "effect";
import { Agents, agentsLayer } from "../src/agents";
import { HOLD, STOP } from "../src/controls";
import { cancelQueued, keepQueued, readQueue } from "../src/delivery-queue";
import {
  Registry,
  foundationLayer,
  registryLayer,
  runDir,
} from "../src/engine";
import type { HostServices } from "../src/engine";
import { Herdr } from "../src/herdr";
import { launchDir, recordLaunch } from "../src/launches";
import type { PlatformServices } from "../src/platform";
import type { Records } from "../src/records";
import { pauseBefore, readStepSteering, reachPause } from "../src/step-steering";
import { installFakeSkills } from "./support/defs";
import { fastForward, runEffect as runLive } from "./support/effect";
import { fixtures, until } from "./support/host";
import { Rig } from "./support/recorder";

const ROOT = new URL("../", import.meta.url).pathname;

let rig: Rig;

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const env = () => rig.pluginEnv({ COLLIE_ROOT: ROOT });
const runEffect = <A, E>(effect: Effect.Effect<A, E, PlatformServices | Records>) =>
  runLive(fastForward(effect));

const hosted = <A, E>(
  run: Effect.Effect<A, E, Registry | HostServices | PlatformServices | Records | Scope.Scope>,
) =>
  run.pipe(
    Effect.provide(
      registryLayer(env().stateDir, {
        placing: { herdr: new Herdr(env()), env: env() },
      }).pipe(
        Layer.provideMerge(
          agentsLayer({
            dir: env().stateDir,
            env: env(),
            herdr: new Herdr(env()),
            harness: "claude",
            model: "opus",
            permissions: "auto",
            compactAtTokens: 0,
            pollMs: 20,
            collectMs: 60_000,
          }),
        ),
        Layer.provideMerge(foundationLayer({ dir: env().stateDir, userDir: rig.userDir })),
      ),
    ),
    Effect.scoped,
    Effect.orDie,
  );

test("control(HOLD, set: false) works on a stopped non-terminal Run and resume reports remaining HOLD", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const registry = yield* Registry;
        const asks = yield* registry.load(`${fixtures}/asks.workflow.ts`);
        const { runId } = yield* registry.start({
          generation: asks,
          request: "hold-stop-1",
          project: rig.projectDir,
          input: { goal: "pick" },
          text: {},
          task: null,
        });
        yield* until(
          () => registry.view(runId),
          (view) => view?.status.status === "suspended",
        );

        yield* registry.control({ runId, control: HOLD, set: true });
        yield* registry.control({ runId, control: STOP, set: true });
        expect((yield* registry.view(runId))?.controls).toEqual([HOLD, STOP]);

        // Releasing HOLD on a stopped non-terminal Run succeeds instead of failing as "finished Run".
        const released = yield* registry.control({ runId, control: HOLD, set: false });
        expect(released.applied).toBe(true);
        expect((yield* registry.view(runId))?.controls).toEqual([STOP]);

        // Re-hold while stopped, then resume -> resume reports that HOLD is still active.
        yield* registry.control({ runId, control: STOP, set: false });
        yield* registry.control({ runId, control: HOLD, set: true });
        yield* registry.control({ runId, control: STOP, set: true });
        const resumed = yield* registry.resume(runId);
        expect(resumed.applied).toBe(true);
        expect(resumed.detail).toContain("still held");

        // On a terminal Run, control(HOLD, set: false) refuses BEFORE mutating step-steering.json.
        const plain = yield* registry.load(`${fixtures}/plain.workflow.ts`);
        const { runId: doneId } = yield* registry.start({
          generation: plain,
          request: "plain-done-1",
          project: rig.projectDir,
          input: { note: "done" },
          text: {},
          task: null,
        });
        yield* until(
          () => registry.view(doneId),
          (view) => view?.status.status === "complete",
        );
        yield* pauseBefore(runDir(env().stateDir, doneId), "step-x", "mk", true);
        yield* reachPause(runDir(env().stateDir, doneId), "step-x");
        expect((yield* readStepSteering(runDir(env().stateDir, doneId))).reached?.step).toBe(
          "step-x",
        );
        const refused = yield* Effect.result(
          registry.control({ runId: doneId, control: HOLD, set: false }),
        );
        expect(refused._tag).toBe("Failure");
        // step-steering.json must remain unmutated when refusal triggers.
        expect((yield* readStepSteering(runDir(env().stateDir, doneId))).reached?.step).toBe(
          "step-x",
        );
      }),
    ),
  ));

test("delivery queue settles gone-agent entries, preserves FIFO order, and supports cancelQueued for step notes", () =>
  runEffect(
    hosted(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const qDir = launchDir(env().stateDir, "r-queue");
        yield* fs.makeDirectory(qDir, { recursive: true });
        yield* keepQueued(qDir, {
          runId: "r-queue",
          request: "req-1",
          text: "first",
          agent: "agent-a",
          stepNote: "req-1",
          result: null,
        });

        // cancelQueued removes pending step-note entry so withdrawNote stops queued delivery.
        expect(yield* cancelQueued(qDir, "req-1")).toBe(true);
        expect(yield* readQueue(qDir)).toEqual([]);
        expect(yield* cancelQueued(qDir, "req-1")).toBe(false);

        // Gone-agent queued entry is settled with terminal result instead of retrying forever.
        yield* recordLaunch({
          agent: "agent-gone",
          output: `${qDir}/out.json`,
          reused: false,
          runId: "r-queue",
          operation: "implement",
          role: "implementer",
          workflow: "plain",
          harness: "claude",
          model: "opus",
        });
        yield* keepQueued(qDir, {
          runId: "r-queue",
          request: "req-gone",
          text: "ping dead agent",
          agent: "agent-gone",
          result: null,
        });
        const agents = yield* Agents;
        const first = yield* agents.steer({
          runId: "r-queue",
          request: "req-gone",
          agent: "agent-gone",
          text: "ping dead agent",
          mode: "now",
        });
        expect(first.delivered).toBe(false);
        expect(first.gone).toBe(true);
        const after = yield* readQueue(qDir);
        expect(after[0]?.result).toMatchObject({ delivered: false, gone: true });

        // FIFO ordering: a newer steer for the same agent queues behind an earlier pending entry.
        yield* keepQueued(qDir, {
          runId: "r-queue",
          request: "req-m1",
          text: "first msg",
          agent: "agent-gone",
          result: null,
        });
        const second = yield* agents.steer({
          runId: "r-queue",
          request: "req-m2",
          agent: "agent-gone",
          text: "second msg",
          mode: "boundary",
        });
        expect(second.queued).toBe(true);
        expect(second.detail).toContain("in order");
        const ordered = yield* readQueue(qDir);
        expect(ordered.map((one) => one.request)).toEqual(["req-gone", "req-m1", "req-m2"]);
      }),
    ),
  ));
