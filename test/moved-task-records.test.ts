import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, FileSystem, flow, Result, Schema } from "effect";
import { BoardSnapshot } from "../src/board-model";
import { evidenceDir, Registry } from "../src/engine";
import { taskChangesText } from "../src/task-changes";
import { runEffect } from "./support/effect";
import { fixtures } from "./support/host";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";

const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

test("a Task moved to Ledger keeps its Activity, review revision and evidence on the same Task, Run and Machine, and Payments no longer shows it or its records", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig);
      yield* rig.startCore();
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      yield* host.session(
        forge,
        Effect.gen(function* () {
          yield* (yield* Registry).load(`${fixtures}/targeted.workflow.ts`);
          const door = yield* host.door;
          const installation = "test-install";
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(`${host.dir()}/installation`, installation);
          const act = (
            request: string,
            action: Parameters<typeof door.act>[0]["actions"][number],
          ) => door.act({ actions: [action], request }).pipe(Effect.map((done) => done[0]));
          const payments =
            (yield* act("p-1", { kind: "project_create", name: "Payments" }))?.project ?? "";
          const ledger =
            (yield* act("p-2", { kind: "project_create", name: "Ledger" }))?.project ?? "";
          const task =
            (yield* act("t-1", {
              kind: "create_task",
              instruction: "Handle duplicate refunds",
              project: payments,
            }))?.task ?? "";
          expect(
            yield* act("c-1", {
              kind: "commitment_open",
              project: payments,
              task,
              text: "Tell the operator when the retention review lands",
            }),
          ).toMatchObject({ state: "applied" });
          const comment =
            (yield* act("post-1", {
              kind: "task_post",
              task,
              text: "Keep refund receipts 90 days",
            }))?.note ?? "";
          const review = yield* door.start({
            project: rig.projectDir,
            id: "targeted",
            request: "start-review",
            input: { target: "mr:gitlab.example.com/payments/api!42" },
            task,
          });
          const dir = `${host.dir()}/runs/${review.runId}`;
          yield* fs.writeFileString(`${dir}/review.md`, "# Retention review\n");
          yield* fs.writeFileString(
            `${dir}/findings.json`,
            asJson([{ id: "F1", status: "open", head: "a1a1a1a" }]),
          );
          yield* fs.makeDirectory(evidenceDir(host.dir(), review.runId), { recursive: true });
          yield* fs.writeFileString(
            `${evidenceDir(host.dir(), review.runId)}/audit.md`,
            "# Ledger retention audit\n",
          );
          yield* door.artefacts({ runId: review.runId, refresh: true });

          const records = Effect.gen(function* () {
            const { context, runs, changes } = yield* Effect.all(
              {
                context: door.taskContext({ task }),
                runs: door.taskRuns({ task }),
                changes: door.taskChanges({ task }),
              },
              { concurrency: "unbounded" },
            );
            return {
              task: context?.task,
              posts: Arr.map(context?.activity.posts ?? [], (one) => [one.id, one.kind, one.text]),
              runs: Arr.map(runs?.runs ?? [], (one) => [
                one.installation,
                one.run,
                Arr.map(one.evidence, (item) => [item.run, item.ref, item.digest]),
              ]),
              reviews: Arr.map(changes?.reviews ?? [], (one) => [
                one.run,
                one.change,
                one.revision,
              ]),
              changes,
              evidence: Arr.flatMap(runs?.runs ?? [], (one) =>
                Arr.map(one.evidence, (item) => [item.run, item.ref]),
              ),
            };
          });
          const handover = (project: string) =>
            door.read({ tool: "collie_handover", input: { project } });
          const [before, beforeHandover] = yield* Effect.all([records, handover(payments)], {
            concurrency: "unbounded",
          });
          expect(Arr.map(before.posts, (one) => one[0])).toContain(comment);
          expect(before.reviews).toEqual([
            [review.runId, "gitlab.example.com/payments/api!42", "a1a1a1a"],
          ]);
          expect(before.evidence).toContainEqual([review.runId, "evidence:audit.md"]);
          expect(beforeHandover).toContain("Keep refund receipts 90 days");

          const moved = yield* act("move-1", {
            kind: "task_file",
            filings: [{ task, project: { installation, id: ledger } }],
          });
          expect(moved?.filed?.[0]?.result).toBe("filed");
          const later =
            (yield* act("post-2", { kind: "task_post", task, text: "Ledger owns the replay now" }))
              ?.note ?? "";

          const {
            after,
            board: snapshot,
            old,
            finished,
          } = yield* Effect.all(
            {
              after: records,
              board: door.boardFresh(),
              old: handover(payments),
              finished: door.finishedTasks({ project: { installation, id: payments } }),
            },
            { concurrency: "unbounded" },
          );
          expect(after.task).toBe(task);
          expect(after.runs).toEqual(before.runs);
          expect(after.reviews).toEqual(before.reviews);
          expect(Arr.map(after.posts, (one) => one[0])).toEqual([
            ...Arr.map(before.posts, (one) => one[0]),
            later,
          ]);
          const report = taskChangesText(task, after.changes);
          expect(report).toContain(review.runId);
          expect(report).toContain("at a1a1a1a");

          const { wire: board } = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ wire: Schema.fromJsonString(BoardSnapshot) }),
          )(snapshot);
          const card = Option.getOrNull(Arr.findFirst(board.tasks, (one) => one.id === task));
          expect(card?.projectId).toEqual({ installation, id: ledger });
          expect(card?.runs).toContain(review.runId);
          expect(Arr.filter(board.tasks, (one) => one.projectId?.id === payments).length).toBe(0);

          expect(Arr.map(board.projects ?? [], (one) => [one.id, one.tasks])).toEqual(
            expect.arrayContaining([
              [payments, 0],
              [ledger, 1],
            ]),
          );

          expect(old).toContain("Tell the operator when the retention review lands");
          expect(old).toContain(`its Task is filed in Project ${ledger} now`);
          expect(old).not.toContain("Ledger owns the replay now");
          expect(old).not.toContain("Keep refund receipts 90 days");
          expect(finished).toEqual({
            tasks: [],
            next: null,
          });
        }).pipe(Effect.scoped),
      );
    }),
  ));
