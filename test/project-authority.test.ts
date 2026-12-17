import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { proves } from "./support/world";
import { stopHost } from "./support/host";
import type { JsonObject } from "../src/schema";

test("a former Manager's own follow-up cannot act on a Task moved out of its Project, while the operator's words and the new Manager can", () =>
  proves(
    "collie-authority-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const door = yield* frontDoor(socketOf(world.state));
        type Door = typeof door;
        const act = (via: Door, action: JsonObject, request: string) =>
          via.act({ actions: [action], request }).pipe(Effect.map((done) => done[0]));
        const payments =
          (yield* act(door, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const ledger =
          (yield* act(door, { kind: "project_create", name: "Ledger" }, "p-2"))?.project ?? "";
        const installation = (yield* hostInstallation(world.state)) ?? "";
        expect(installation).not.toBe("");
        const task =
          (yield* act(
            door,
            { kind: "create_task", instruction: "Handle duplicate refunds", project: payments },
            "t-1",
          ))?.task ?? "";
        const managerOf = (project: string, said?: string) =>
          Effect.gen(function* () {
            const chat = yield* frontDoor(socketOf(world.state));
            const voice = {
              frontDoor: "chat" as const,
              conversation: `flock@mk-pc/${installation}:${project}`,
              project: { installation, id: project },
            };
            yield* chat.declare(said === undefined ? voice : { ...voice, said });
            return chat;
          });
        const post = (via: Door, text: string, request: string) =>
          act(via, { kind: "task_post", task, text }, request);
        const into = (project: string) => ({
          kind: "task_file",
          filings: [{ task, project: { installation, id: project } }],
        });

        const run = (yield* door.start({
          project: world.project,
          id: "attended",
          request: "start-1",
          input: { work: "refunds" },
          task,
        })).runId;
        const former = yield* managerOf(payments);
        expect((yield* post(former, "Checked the refunds Run.", "f-1"))?.state).toBe("applied");

        expect((yield* act(door, into(ledger), "move-1"))?.state).toBe("applied");

        const followUp = yield* post(former, "Following up: refunds still pending.", "f-2");
        expect(followUp?.state).toBe("skipped");
        expect(followUp?.note).toContain(`${task} is not in this Project`);
        const takeBack = yield* act(former, into(payments), "f-3");
        expect(takeBack?.state).toBe("skipped");
        const held = yield* act(former, { kind: "hold", run }, "f-6");
        expect(held?.state).toBe("skipped");
        expect(held?.note).toContain(`${task} is not in this Project`);
        expect(
          (yield* act(
            former,
            { kind: "commitment_open", project: payments, task, text: "Chase the refunds" },
            "f-4",
          ))?.state,
        ).toBe("skipped");

        const current = yield* managerOf(ledger);
        expect((yield* post(current, "Ledger has it now.", "l-1"))?.state).toBe("applied");
        const asked = yield* managerOf(payments, "Post that the refunds are still pending.");
        expect((yield* post(asked, "Refunds are still pending.", "f-5"))?.state).toBe("applied");

        const posts = Arr.map(
          (yield* door.taskContext({ task }))?.activity.posts ?? [],
          (one) => one.text,
        );
        expect(posts).toContain("Checked the refunds Run.");
        expect(posts).toContain("Ledger has it now.");
        expect(posts).toContain("Refunds are still pending.");
        expect(posts).not.toContain("Following up: refunds still pending.");
        expect((yield* act(door, into(ledger), "move-2"))?.filed?.[0]?.result).toBe("already");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["attended.workflow.ts"],
  ));

test("a Manager cannot act on another Project via project-bearing actions", () =>
  proves(
    "collie-authority-cross-project-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const door = yield* frontDoor(socketOf(world.state));
        type Door = typeof door;
        const act = (via: Door, action: JsonObject, request: string) =>
          via.act({ actions: [action], request }).pipe(Effect.map((done) => done[0]));
        const payments =
          (yield* act(door, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const ledger =
          (yield* act(door, { kind: "project_create", name: "Ledger" }, "p-2"))?.project ?? "";
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const paymentsManager = yield* frontDoor(socketOf(world.state));
        yield* paymentsManager.declare({
          frontDoor: "agent",
          project: { installation, id: payments },
        });

        const crossActions: ReadonlyArray<JsonObject> = [
          { kind: "manager_set", project: ledger, grants: { start: "ask" } },
          { kind: "commitment_open", project: ledger, text: "Cross-project promise" },
          { kind: "project_describe", project: ledger, text: "Hijacked" },
          { kind: "create_task", project: ledger, instruction: "Hijacked task" },
        ];
        for (const [index, action] of crossActions.entries()) {
          const outcome = yield* act(paymentsManager, action, `cross-${index}`);
          expect(outcome?.state).toBe("skipped");
          expect(outcome?.note).toContain(`Project ${ledger} is not this Manager's Project`);
        }

        const ownTask =
          (yield* act(
            door,
            { kind: "create_task", instruction: "Owned by Payments", project: payments },
            "t-own",
          ))?.task ?? "";
        const moveToLedger = yield* act(
          paymentsManager,
          {
            kind: "task_file",
            filings: [{ task: ownTask, project: { installation, id: ledger } }],
          },
          "cross-file-same-machine",
        );
        expect(moveToLedger?.state).toBe("skipped");
        expect(moveToLedger?.note).toContain(`Project ${ledger} is not this Manager's Project`);

        const moveToRemote = yield* act(
          paymentsManager,
          {
            kind: "task_file",
            filings: [{ task: ownTask, project: { installation: "other-machine", id: payments } }],
          },
          "cross-file-remote-machine",
        );
        expect(moveToRemote?.state).toBe("skipped");
        expect(moveToRemote?.note).toContain("cannot file Tasks into it on its own");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    [],
  ));
