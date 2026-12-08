import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Queue, Stream } from "effect";
import type { BoardMessage } from "../src/board-model";
import { verifyAsked } from "../src/checks";
import { countsIn } from "../src/costs";
import { checkFinished } from "../src/verify";
import { frontDoor, socketOf } from "../src/host";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { openHost, runDirOf, workspace } from "./support/host";
import type { VerifyEvent } from "../src/verify-model";

const heldHost = (prefix: string) =>
  Effect.gen(function* () {
    const { dir, wf, state } = yield* workspace(prefix);
    const hold = `${dir}/hold`;
    const host = yield* openHost(state, {
      env: { COLLIE_COSTS_FILE: `${dir}/costs`, COLLIE_COSTS_HOLD_BUILDS: hold },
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
    return { dir, state, host, door, holding, released, rows: countsIn(`${dir}/costs.counts`) };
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

      yield* released;
      const moved = (message: BoardMessage) =>
        message._tag === "Upsert" && message.task.run === run;
      const nextFace = yield* Queue.take(faces).pipe(Effect.timeout("20 seconds"));
      const nextBoard = yield* Queue.take(board).pipe(Effect.timeout("20 seconds"));
      expect([moved(nextFace), moved(nextBoard)]).toEqual([true, true]);
    }).pipe(Effect.scoped),
  ));

test("a verify's first value arrives while a build is held, and reads no Run's records", () =>
  runEffect(
    Effect.gen(function* () {
      const { host, door, holding, state, rows } = yield* heldHost("collie-first-verify-");
      yield* host.ask({ op: "start", id: "proof", runId: "r1", input: { note: "verify" } });
      const run = Str.replace(`${state}/runs/`, "")(yield* runDirOf(state, "r1"));
      yield* holding;
      yield* host.ask({ op: "start", id: "proof", runId: "r2", input: { note: "held" } });
      // WARNING: a start's own background reads go on for a while; the first value is timed once they stop.
      const quiet = Effect.gen(function* () {
        let last = -1;
        while (rows().rows_read !== last) {
          last = rows().rows_read;
          yield* Effect.sleep("1 second");
        }
      });
      const firstOf = Effect.gen(function* () {
        yield* quiet;
        const before = rows().rows_read;
        const events = yield* reading(
          door.verify({
            runId: run,
            name: "first",
            executable: "true",
            argv: [],
            expect: "pass",
          }),
        );
        const first = yield* Queue.take(events).pipe(Effect.timeout("10 seconds"));
        const read = rows().rows_read - before;
        const result = yield* Queue.take(events).pipe(
          Effect.repeat({ until: (one) => one._tag === "Result" }),
          Effect.timeout("30 seconds"),
        );
        return { first, read, result };
      });

      // WARNING: the rows counter is the whole host's, so one verify can share its window with a background read.
      const tries = yield* Effect.all([firstOf, firstOf, firstOf]);
      const [once, , again] = tries;

      expect(Math.min(...Arr.map(tries, (one) => one.read))).toBe(0);
      expect(once.result._tag === "Result" && once.result.verification.result).toBe("pass");
      const said = (event: typeof VerifyEvent.Type) => (event._tag === "Output" ? event.text : "");
      expect(said(once.first)).toContain("no usual time");
      expect(said(again.first)).toContain("usually");
    }).pipe(Effect.scoped),
  ));

test("a Check that finished in a known time is the next verify's usual, and a name never run has none", () => {
  checkFinished("usual-x", 42);

  expect(verifyAsked("usual-x", 1, "vm-a")).toBe(
    '"usual-x": usually 42 s; 1 other Check running on vm-a\n',
  );
  expect(verifyAsked("never-run", 0, "vm-a")).toBe(
    '"never-run": no usual time yet; no other Checks running on vm-a\n',
  );
});
