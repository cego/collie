import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import { Clock, Effect, FileSystem, Layer, Result } from "effect";
import * as Arr from "effect/Array";
import { ChildProcessSpawner, CommandLine } from "effect/process";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import { AUDIT_FILE } from "../../src/audit";
import { FrontDoorRpcs } from "../../src/board-model";
import { countCosts, countingSpawner, countsNow } from "../../src/costs";
import { foregroundFileSystem } from "../../src/foreground";
import { frontDoor, socketOf } from "../../src/host";
import { stringifyJson } from "../../src/json";
import { runEffect } from "../support/effect";
import { Rig } from "../support/recorder";
import { watching } from "../support/watching";

const reading = await runEffect(
  Effect.gen(function* () {
    // WARNING: give the initial board build a duration, then hold background timers during the request.
    const live = yield* Clock.Clock;
    let time = yield* Clock.currentTimeMillis;
    const millis = () => ++time;
    const nanos = () => BigInt(millis()) * 1_000_000n;
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: millis,
      currentTimeMillis: Effect.sync(millis),
      currentTimeNanosUnsafe: nanos,
      currentTimeNanos: Effect.sync(nanos),
      monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: live.monotonicTimeNanos,
      sleep: () => Effect.never,
    };
    const rig = yield* Rig.scoped();
    const host = watching(rig);
    const forge = yield* host.gitlab({ installed: false, loggedIn: [], login: "mk", mrs: [] });
    const state = host.dir();
    const socket = socketOf(state);
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${state}/shell`, { recursive: true });
    yield* fs.writeFileString(`${state}/shell/${AUDIT_FILE}`, "");
    yield* countCosts;
    return yield* host
      .session(
        forge,
        Effect.gen(function* () {
          const handlers = yield* host.doorHandlers;
          yield* Layer.build(
            RpcServer.layer(FrontDoorRpcs.omit("board", "faces")).pipe(
              Layer.provide(RpcServer.layerProtocolSocketServer),
              Layer.provide(RpcSerialization.layerNdjson),
              Layer.provide(BunSocketServer.layer({ path: socket })),
              Layer.provide(Layer.succeedContext(handlers)),
            ),
          );
          const door = yield* frontDoor(socket);
          yield* door.declare({ frontDoor: "desktop", from: { client: "test-desktop" } });
          yield* door.cardDetail({ task: "missing-task" });
          const script = Arr.join(
            Arr.map(
              [
                process.execPath,
                `${import.meta.dir}/tell-hook.fixture.ts`,
                state,
                `${rig.projectDir}/notes.txt`,
              ],
              (word) => Result.getOrThrow(CommandLine.quote(word)),
            ),
            " ",
          );
          const before = countsNow() ?? null;
          const shell = yield* door.shell({ request: "shell-1", script: `exec ${script}` });
          if (shell.code !== 0) {
            throw new Error(shell.stderr);
          }
          const after = countsNow() ?? null;
          yield* door.wrote({ paths: [`${rig.projectDir}/notes.txt`] });
          const afterWrite = countsNow() ?? null;
          return {
            exitCode: shell.code,
            counted:
              before === null || after === null || afterWrite === null
                ? null
                : {
                    files: after.files_read - before.files_read,
                    commands: after.commands_spawned - before.commands_spawned,
                    moved: {
                      delivery: after.moved_facts.delivery - before.moved_facts.delivery,
                      agent: after.moved_facts.agent - before.moved_facts.agent,
                      notice: after.moved_facts.notice - before.moved_facts.notice,
                      decision: after.moved_facts.decision - before.moved_facts.decision,
                    },
                    normalWriteNotices: afterWrite.moved_facts.notice - after.moved_facts.notice,
                  },
          };
        }),
      )
      .pipe(Effect.provideService(Clock.Clock, clock));
  }).pipe(
    Effect.updateService(FileSystem.FileSystem, foregroundFileSystem),
    Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, countingSpawner),
  ),
);
process.stdout.write(`${stringifyJson(reading)}\n`);
