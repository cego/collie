import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem, Result, Schema, Stream, flow } from "effect";

import { BoardMessage } from "../src/board-model";
import type { TaskView } from "../src/board-model";
import { writeProject } from "../src/project";
import { writeTask } from "../src/task";
import { Rig } from "./support/recorder";
import { runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures } from "./support/host";
import { until, watching } from "./support/watching";
import { PROJECT } from "./support/forge";
import type { FakeMr, ForgeModel } from "./support/forge";

const SHARED = "feature/checkout-v2";
const HEAD = Str.repeat("a", 40);
const urlOf = (iid: string) => `https://gitlab.example.com/group/app/-/merge_requests/${iid}`;
const MR = urlOf("30");
const REVERT = urlOf("31");
const PLAIN = urlOf("32");

const mrOf = (iid: string, state: FakeMr["state"]) => {
  const made: FakeMr = {
    project: PROJECT.gitlab,
    iid,
    state,
    head: HEAD,
    targetBranch: SHARED,
  };
  return made;
};

const modelOf = (state: FakeMr["state"]) => {
  const returned: ForgeModel = {
    installed: true,
    loggedIn: ["gitlab.example.com"],
    login: "mk",
    mrs: [mrOf("30", "merged"), mrOf("31", state), mrOf("32", "merged")],
  };
  return returned;
};

let rig: Rig;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runLive(rig.close()));

const decoded = flow(
  Schema.decodeUnknownResult(Schema.fromJsonString(BoardMessage)),
  Result.getOrThrow,
);

const following = (board: Stream.Stream<BoardMessage | { readonly wire: string }, unknown>) =>
  Effect.gen(function* () {
    const shown = new Map<string, TaskView>();
    yield* board.pipe(
      Stream.runForEach((sent) =>
        Effect.sync(() => {
          const message = "wire" in sent ? decoded(sent.wire) : sent;
          if (message._tag === "Snapshot") {
            shown.clear();
            for (const task of message.tasks) {
              shown.set(task.id, task);
            }
          } else if (message._tag === "Upsert") {
            shown.set(message.task.id, message.task);
          } else if (message._tag === "Remove") {
            shown.delete(message.id);
          }
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    return (run: string) =>
      Option.getOrUndefined(Arr.findFirst([...shown.values()], (card) => card.runs.includes(run)));
  });

const cardWhen = (
  cardOf: (run: string) => TaskView | undefined,
  run: string,
  what: string,
  done: (card: TaskView | undefined) => boolean,
) =>
  Effect.catchDefect(
    until(() => Effect.sync(() => cardOf(run)), done, 120),
    () => Effect.die(new Error(`${what} never came`)),
  );

test("a Task whose latest merged merge request a revert Run opened carries target.reverted, and a Task with no revert has none", () => {
  const host = watching(rig, undefined, { harness: "codex", model: "default" }, true);
  return host.runEffect(
    Effect.flatMap(host.gitlab(modelOf("open")), (forge) =>
      host.session(
        forge,
        Effect.gen(function* () {
          yield* host.mergeWatchedWith({ every: "100 millis" });
          yield* writeProject({
            id: "project-app",
            name: "App",
            created_at: "2026-12-14T00:00:00.000Z",
            repository: PROJECT.gitlab,
            shared_branches: [
              {
                name: "Checkout",
                branch: SHARED,
                created_at: "2026-12-14T00:00:00.000Z",
                by: "mk",
              },
            ],
          });
          for (const id of ["task-reverted", "task-plain"]) {
            yield* writeTask({
              id,
              workspace: null,
              label: `App | ${id}`,
              cwd: rig.projectDir,
              created_at: "2026-12-14T00:00:00.000Z",
            });
          }
          const cardOf = yield* following((yield* host.door).board());
          const original = yield* host.started(
            `${fixtures}/records-mr.workflow.ts`,
            "original",
            { mr: MR },
            "task-reverted",
          );
          const revert = yield* host.started(
            `${fixtures}/reverts-mr.workflow.ts`,
            "revert",
            { mr: MR, opened: REVERT },
            "task-reverted",
          );
          const plain = yield* host.started(
            `${fixtures}/records-mr.workflow.ts`,
            "plain",
            { mr: PLAIN },
            "task-plain",
          );
          const initial = yield* cardWhen(
            cardOf,
            revert.runId,
            "the reverted Task before its revert merges",
            (card) =>
              card?.runs.includes(original.runId) === true &&
              card.runs.includes(revert.runId) &&
              card.mr !== null &&
              card.target !== undefined,
          );
          expect(initial?.target).toEqual({
            branch: SHARED,
            shared: "Checkout",
          });

          yield* forge.set(modelOf("merged"));
          const reverted = yield* cardWhen(
            cardOf,
            revert.runId,
            "the reverted Task",
            (card) => card?.target?.reverted !== undefined,
          );
          expect(reverted?.target).toEqual({
            branch: SHARED,
            shared: "Checkout",
            reverted: { mr: REVERT },
          });
          const plainCard = yield* cardWhen(
            cardOf,
            plain.runId,
            "the plain Task",
            (card) => card?.target !== undefined,
          );
          expect(plainCard?.target).toEqual({ branch: SHARED, shared: "Checkout" });
          yield* until(
            () => host.status(plain.runId),
            (run) => run?.status.status === "complete",
            120,
          );
          expect(cardOf(plain.runId)?.target?.reverted).toBeUndefined();
        }).pipe(Effect.orDie),
      ),
    ),
  );
}, 30000);
