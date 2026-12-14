import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Option, Result, Schema, Stream, flow } from "effect";
import { BoardMessage } from "../src/board-model";
import type { TaskView } from "../src/board-model";
import { Wired } from "../src/publication";
import { RunRecords } from "../src/run-records";
import { encodeVerifying, VERIFYING } from "../src/verify";
import { installFakeSkills } from "./support/defs";
import { runEffect as runLive } from "./support/effect";
import type { ForgeModel } from "./support/forge";
import { Rig } from "./support/recorder";
import { ROOT, until, watching } from "./support/watching";

const NO_FORGE: ForgeModel = { installed: true, loggedIn: [], login: "mk", mrs: [] };
const messageOf = flow(
  Schema.decodeUnknownResult(Wired),
  Result.getOrThrow,
  (wired) => wired.wire,
  Schema.decodeUnknownResult(Schema.fromJsonString(BoardMessage)),
  Result.getOrThrow,
);

let rig: Rig;
let host: ReturnType<typeof watching>;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      host = watching(rig);
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runLive(rig.close()));

const checking = (told: ReadonlyArray<BoardMessage>) => {
  let card: TaskView | undefined;
  for (const message of told) {
    if (message._tag === "Snapshot") {
      card = Arr.findFirst(message.tasks, (one) => one.check?.name === "lint").pipe(
        Option.getOrUndefined,
      );
    } else if (message._tag === "Upsert" && message.task.check?.name === "lint") {
      card = message.task;
    }
  }
  return card;
};

test("a card's face leaves its Check tail to the detail read by its revision, and the board still carries it", () =>
  host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const { runId } = yield* host.started(
            `${ROOT}test/fixtures/workflows/plain.workflow.ts`,
            "face-1",
            { note: "hi" },
          );
          const fs = yield* FileSystem.FileSystem;
          const log = `${host.dir()}/lint.log`;
          yield* fs.writeFileString(log, "lint: first\nlint: second\n").pipe(Effect.orDie);
          const records = yield* RunRecords;
          yield* records.setControl(
            VERIFYING,
            runId,
            encodeVerifying({
              name: "lint",
              executable: "bun",
              argv: ["run", "lint"],
              pass: "ci",
              job: "lint",
              round: null,
              revision: "abc",
              base: null,
              started: "2026-10-01T09:00:00Z",
              log,
            }),
          );

          const door = yield* host.door;
          const faces: Array<BoardMessage> = [];
          const boards: Array<BoardMessage> = [];
          yield* door.faces().pipe(
            Stream.runForEach((one) => Effect.sync(() => faces.push(messageOf(one)))),
            Effect.forkScoped,
          );
          yield* door.board().pipe(
            Stream.runForEach((one) => Effect.sync(() => boards.push(messageOf(one)))),
            Effect.forkScoped,
          );
          const face = yield* until(
            () => Effect.sync(() => checking(faces)),
            (card) => card !== undefined,
          );
          expect(face!.check!.lastLines).toBeUndefined();
          const full = yield* until(
            () => Effect.sync(() => checking(boards)),
            (card) => card !== undefined,
          );
          expect(full!.check!.lastLines).toEqual(["lint: first", "lint: second"]);

          const detail = yield* door.cardDetail({ task: face!.id });
          expect(detail !== null && "check" in detail ? detail.check?.lastLines : null).toEqual([
            "lint: first",
            "lint: second",
          ]);
          const revision = detail !== null && "revision" in detail ? detail.revision : "";
          expect(yield* door.cardDetail({ task: face!.id, held: revision })).toEqual({
            _tag: "Unchanged",
            revision,
          });
          yield* fs
            .writeFileString(log, "lint: first\nlint: second\nlint: third\n")
            .pipe(Effect.orDie);
          const moved = yield* door.cardDetail({ task: face!.id, held: revision });
          expect(moved !== null && "check" in moved ? moved.check?.lastLines.at(-1) : null).toBe(
            "lint: third",
          );
          expect(yield* door.cardDetail({ task: "task-none" })).toBeNull();
          expect(yield* door.capabilities()).toEqual({
            files: true,
            artefacts: true,
            faces: true,
            projectSuggestions: true,
            projectBacklog: true,
            projectDescription: true,
            sharedBranches: true,
            projectArtefacts: true,
            finishedIssues: true,
          });
        }),
      );
    }),
  ));
