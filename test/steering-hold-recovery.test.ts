import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Schema } from "effect";
import type { Scope } from "effect";
import { Agents, agentsLayer } from "../src/agents";
import { recordAudit } from "../src/audit";
import { HOLD, STOP } from "../src/controls";
import { cancelQueued, keepQueued, readQueue } from "../src/delivery-queue";
import { Registry, foundationLayer, registryLayer, runDir } from "../src/engine";
import type { HostServices, RemoteProjectLookup, RemoteProjectResult } from "../src/engine";
import { Host } from "../src/sdk";
import { Herdr } from "../src/herdr";
import { launchDir, recordLaunch } from "../src/launches";
import type { PlatformServices } from "../src/platform";
import type { ProjectRecord } from "../src/project";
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
  remoteProject?: RemoteProjectLookup,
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
        Layer.provideMerge(
          foundationLayer({
            dir: env().stateDir,
            userDir: rig.userDir,
            ...(remoteProject !== undefined && { remoteProject }),
          }),
        ),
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

        const released = yield* registry.control({ runId, control: HOLD, set: false });
        expect(released.applied).toBe(true);
        expect((yield* registry.view(runId))?.controls).toEqual([STOP]);

        yield* registry.control({ runId, control: STOP, set: false });
        yield* registry.control({ runId, control: HOLD, set: true });
        yield* registry.control({ runId, control: STOP, set: true });
        const resumed = yield* registry.resume(runId);
        expect(resumed.applied).toBe(true);
        expect(resumed.detail).toContain("still held");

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

        expect(yield* cancelQueued(qDir, "req-1")).toBe(true);
        expect(yield* readQueue(qDir)).toEqual([]);
        expect(yield* cancelQueued(qDir, "req-1")).toBe(false);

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
        expect(Arr.map(ordered, (one) => one.request)).toEqual(["req-gone", "req-m1", "req-m2"]);
      }),
    ),
  ));

test("mergeGoGrant queries remoteProject for a Flock peer's Project instead of unconditionally denying another Machine", () =>
  runEffect(
    Effect.gen(function* () {
      const peerOwner = { installation: "peer-machine-a", id: "proj-remote" } as const;
      const baseProject: ProjectRecord = {
        id: "proj-remote",
        name: "Remote Shop",
        created_at: "2026-12-16T00:00:00Z",
        grants: { merge_shared: "ask" },
      };
      let nextRemote: Effect.Effect<RemoteProjectResult> = Effect.succeed({
        _tag: "Denied",
        reason: "its Project's Machine peer-machine-a is not paired here",
      });
      yield* hosted(
        Effect.gen(function* () {
          const registry = yield* Registry;
          const host = yield* Host;
          const plain = yield* registry.load(`${fixtures}/plain.workflow.ts`);
          const { runId } = yield* registry.start({
            generation: plain,
            request: "remote-merge-go-1",
            project: rig.projectDir,
            input: { note: "remote" },
            text: {},
            task: null,
          });
          yield* recordAudit(runDir(env().stateDir, runId), {
            operation: "start",
            request: "remote-merge-go-1",
            origin: "agent",
            project: peerOwner,
            result: Schema.String,
            value: runId,
          });
          const ask = () =>
            host.mergeGoGrant({
              runId,
              cwd: rig.projectDir,
              mrs: ["https://github.com/cego/shop/pull/42"],
              head: "abc1234",
              mergeOnly: true,
            });

          expect(yield* ask()).toEqual({
            _tag: "NotGranted",
            reason: "its Project's Machine peer-machine-a is not paired here",
          });

          nextRemote = Effect.succeed({ _tag: "Found", project: baseProject });
          expect(yield* ask()).toEqual({
            _tag: "NotGranted",
            reason: "Remote Shop's merge_shared grant is set to ask",
          });

          nextRemote = Effect.succeed({
            _tag: "Found",
            project: {
              ...baseProject,
              grants: { merge_shared: "own" },
              archived_at: "2026-12-16T01:00:00Z",
            },
          });
          expect(yield* ask()).toEqual({
            _tag: "NotGranted",
            reason: "the Manager's Project is unavailable",
          });
        }),
        () => nextRemote,
      );
    }),
  ));
