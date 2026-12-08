import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Queue, Stream } from "effect";
import * as Headers from "effect/http/Headers";
import { ServerClient } from "effect/rpc/Rpc";
import { RequestId } from "effect/rpc/RpcMessage";
import { TestClock } from "effect/testing";
import { FrontDoorRpcs } from "../src/board-model";
import type { BoardMessage } from "../src/board-model";
import { writeConfigValue } from "../src/config";
import { costsTaken, rowsReadSoFar } from "../src/costs";
import { frontDoor, socketOf } from "../src/host";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { fixtures, openHost, runDirOf, workspace } from "./support/host";
import type { VerifyEvent } from "../src/verify-model";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";

const NO_FORGE = { installed: true, loggedIn: [], login: "mk", mrs: [] };

const heldHost = (prefix: string) =>
  Effect.gen(function* () {
    const { dir, wf, state } = yield* workspace(prefix);
    yield* writeConfigValue(`${dir}/install/user`, "check_concurrency", 2);
    const hold = `${dir}/hold`;
    const host = yield* openHost(state, {
      env: {
        COLLIE_COSTS_FILE: `${dir}/costs`,
        COLLIE_COSTS_HOLD_BUILDS: hold,
      },
    });
    yield* Effect.addFinalizer(() => host.stop);
    yield* host.ask({ op: "load", entry: `${wf}/proof.workflow.ts` });
    const fs = yield* FileSystem.FileSystem;
    const door = yield* frontDoor(socketOf(state)).pipe(Effect.orDie);
    const holding = exec(["mkfifo", hold]).pipe(Effect.asVoid);
    // WARNING: the write returns once a held build has opened the FIFO and read it to its end.
    const released = fs
      .writeFileString(hold, "")
      .pipe(Effect.andThen(fs.remove(hold)), Effect.orDie);
    return { dir, state, host, door, holding, released };
  });

const reading = <A>(messages: Stream.Stream<A, unknown>) =>
  Effect.gen(function* () {
    const read = yield* Queue.unbounded<A>();
    yield* messages.pipe(
      Stream.runForEach((one) => Queue.offer(read, one)),
      Effect.ignore,
      Effect.forkScoped,
    );
    return read;
  });

const names = (message: BoardMessage) =>
  message._tag === "Snapshot" ? Arr.map(message.tasks, (one) => one.run) : [];

test("a new faces or board subscriber gets the last publication while a build is held, and the next one after it", () =>
  runEffect(
    Effect.gen(function* () {
      const { host, door, holding, released, state } = yield* heldHost("collie-first-faces-");
      const before = yield* Stream.runHead(door.faces()).pipe(Effect.orDie);
      expect(before._tag).toBe("Some");

      yield* holding;
      yield* host.ask({ op: "start", id: "proof", runId: "r1", input: { note: "held" } });
      const run = Str.replace(`${state}/runs/`, "")(yield* runDirOf(state, "r1"));
      const faces = yield* reading(door.faces());
      const board = yield* reading(door.board());
      const firstFace = yield* Queue.take(faces).pipe(Effect.timeout("10 seconds"));
      const firstBoard = yield* Queue.take(board).pipe(Effect.timeout("10 seconds"));

      expect([firstFace._tag, firstBoard._tag]).toEqual(["Snapshot", "Snapshot"]);
      expect(names(firstFace)).not.toContain(run);
      expect(names(firstBoard)).not.toContain(run);
      const firstVerify = yield* Stream.runHead(
        door.verify({
          runId: run,
          name: "blocked-build",
          executable: "true",
          argv: [],
          expect: "pass",
        }),
      ).pipe(Effect.timeout("10 seconds"));
      expect(firstVerify._tag === "Some" && said(firstVerify.value)).toContain(
        '"blocked-build": no usual time yet',
      );

      yield* released;
      const moved = (message: BoardMessage) =>
        message._tag === "Upsert" && message.task.run === run;
      const nextFace = yield* Queue.take(faces).pipe(Effect.timeout("20 seconds"));
      const nextBoard = yield* Queue.take(board).pipe(Effect.timeout("20 seconds"));
      expect([moved(nextFace), moved(nextBoard)]).toEqual([true, true]);
    }).pipe(Effect.scoped),
  ));

const said = (event: typeof VerifyEvent.Type) => (event._tag === "Output" ? event.text : "");

const verifyOf = (
  door: Effect.Success<ReturnType<typeof frontDoor>>,
  runId: string,
  name: string,
  argv: ReadonlyArray<string>,
  executable: string,
) => reading(door.verify({ runId, name, executable, argv, expect: "pass" }));

const resultOf = (events: Queue.Queue<typeof VerifyEvent.Type>) =>
  Queue.take(events).pipe(
    Effect.repeat({ until: (one) => one._tag === "Result" }),
    Effect.timeout("30 seconds"),
  );

test("pulling a cold verify's first value reads no rows", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      yield* costsTaken(`${rig.root}/costs`);
      yield* rig.startCore();
      const host = watching(rig);
      const forge = yield* host.gitlab(NO_FORGE);
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const handlers = yield* host.doorHandlers;
          const { runId } = yield* host.started(`${fixtures}/proof.workflow.ts`, "cold", {
            note: "cold",
          });
          const verify = yield* FrontDoorRpcs.accessHandler("verify").pipe(
            Effect.provideContext(handlers),
          );
          const events = verify(
            { runId, name: "cold", executable: "true", argv: [], expect: "pass" },
            {
              client: new ServerClient(0),
              requestId: RequestId(0),
              remoteParentSpan: undefined,
              headers: Headers.empty,
            },
          );
          if (Effect.isEffect(events)) {
            return yield* Effect.die("verify did not open a stream");
          }
          const before = rowsReadSoFar();
          // oxlint-disable-next-line effecttsgo/run-effect-inside-effect -- Keep unrelated host fibers outside the counter window.
          const first = Effect.runSync(Stream.runHead(events));
          expect(rowsReadSoFar() - before).toBe(0);
          expect(first._tag === "Some" && said(first.value)).toContain(
            '"cold": no usual time yet; no other Checks running on',
          );
        }),
      );
    }).pipe(Effect.scoped),
  ));

test("the next verify of a Check says how long its last run took, and a name never run has none", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      yield* rig.startCore();
      const host = watching(rig);
      const forge = yield* host.gitlab(NO_FORGE);
      const live = yield* Clock.Clock;
      const clock = yield* TestClock.make();
      yield* clock.setTime(yield* Clock.currentTimeMillis);
      const measured: Clock.Clock = { ...clock, sleep: (duration) => live.sleep(duration) };
      yield* host
        .session(
          forge,
          Effect.gen(function* () {
            const door = yield* host.door;
            const { runId } = yield* host.started(`${fixtures}/proof.workflow.ts`, "duration", {
              note: "usual",
            });
            const gate = `${rig.root}/finish`;
            const fs = yield* FileSystem.FileSystem;
            yield* exec(["mkfifo", gate]);
            const verify = {
              runId,
              name: "timed",
              executable: "cat",
              argv: [gate],
              expect: "pass" as const,
            };
            const cold = yield* reading(door.verify(verify));
            expect(said(yield* Queue.take(cold))).toContain('"timed": no usual time yet');
            yield* Queue.take(cold).pipe(Effect.repeat({ until: (one) => one._tag === "Started" }));
            yield* clock.adjust("42 seconds");
            yield* fs.writeFileString(gate, "");
            const finished = yield* resultOf(cold);
            expect(finished._tag === "Result" && finished.verification.seconds).toBe(42);

            const next = yield* Stream.runHead(door.verify(verify));
            expect(next._tag === "Some" && said(next.value)).toContain('"timed": usually 42 s');
            const unseen = yield* Stream.runHead(door.verify({ ...verify, name: "unseen" }));
            expect(unseen._tag === "Some" && said(unseen.value)).toContain(
              '"unseen": no usual time yet',
            );
          }),
        )
        .pipe(Effect.provideService(Clock.Clock, measured));
    }).pipe(Effect.scoped),
  ));

test("a verify counts the Checks running, not the requests waiting on one", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, host, door, state } = yield* heldHost("collie-first-running-");
      yield* host.ask({ op: "start", id: "proof", runId: "r1", input: { note: "running" } });
      const run = Str.replace(`${state}/runs/`, "")(yield* runDirOf(state, "r1"));
      const gate = `${dir}/gate`;
      yield* exec(["mkfifo", gate]);

      const ran = yield* verifyOf(door, run, "gated", [gate], "cat");
      yield* Queue.take(ran).pipe(
        Effect.repeat({ until: (one) => one._tag === "Started" }),
        Effect.timeout("30 seconds"),
      );
      const waited = yield* verifyOf(door, run, "gated", [gate], "cat");
      yield* Queue.take(waited).pipe(
        Effect.repeat({ until: (one) => Str.includes("already running")(said(one)) }),
        Effect.timeout("30 seconds"),
      );
      const other = yield* verifyOf(door, run, "other", [], "true");
      const first = said(yield* Queue.take(other));

      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(gate, "").pipe(Effect.orDie);
      yield* Effect.all([resultOf(ran), resultOf(waited), resultOf(other)]);
      expect(first).toContain('"other": no usual time yet; 1 other Check running on');
    }).pipe(Effect.scoped),
  ));
