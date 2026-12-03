import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option } from "effect";
import { connect, frontDoor, socketOf } from "../src/host";
import { pinOf } from "../src/task-context";
import { recordsAt, registeredAt } from "./support/records";
import { proves } from "./support/world";
import { stopHost, until } from "./support/host";
import type { JsonObject } from "../src/schema";

const count = (text: string, part: string) => Str.split(text, part).length - 1;

test("a delegated outcome keeps one Task, briefs its Run with the Manager, and the Manager records each follow-up once and answers a consult against the decision and evidence", () =>
  proves(
    "collie-delegate-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const door = yield* frontDoor(socketOf(world.state));
        const act = (action: JsonObject, request: string) =>
          door.act({ actions: [action], request }).pipe(Effect.map((done) => done[0]));
        const project =
          (yield* act({ kind: "project_create", name: "Payments" }, "project-1"))?.project ?? "";

        const outcome = "Handle duplicate refunds in payments-api";
        const delegated = yield* act({ kind: "create_task", instruction: outcome, project }, "d-1");
        const again = yield* act({ kind: "create_task", instruction: outcome, project }, "d-2");
        const task = delegated?.task ?? "";
        expect(task).not.toBe("");
        expect(again?.task).toBe(task);
        expect(again?.note).toContain("reused");

        const decision =
          (yield* act(
            { kind: "task_decision", task, text: "Keep refund receipts 90 days." },
            "dec-1",
          ))?.note ?? "";
        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${world.home}/outputs.json`,
          '[{"verdict":"done"}]',
        );
        const started = yield* door.start({
          project: world.project,
          id: "attended",
          request: "start-1",
          input: { work: "refunds" },
          task,
        });
        const run = started.runId;
        const host = yield* connect(world.state);
        yield* until(
          () => host.run({ runId: run }),
          (view) => Arr.some(view?.waiting ?? [], (one) => one.answer === null),
        );
        const implementer = Option.getOrThrow(
          Arr.findFirst(yield* registeredAt(world.state), (entry) => entry.runId === run),
        ).agent;
        const pin = yield* Effect.provide(pinOf(run), recordsAt(world.state));
        expect(pin?.briefing).toContain(`Keep refund receipts 90 days. (${decision})`);
        expect(pin?.briefing).toContain(`Project ${project}`);
        expect(pin?.briefing).toContain("Manager");

        expect(
          (yield* act(
            {
              kind: "commitment_open",
              project,
              task,
              text: "Tell the operator when duplicate refunds are handled",
              source: run,
              awaiting: "the Run's result",
            },
            "open-1",
          ))?.note,
        ).toBe("c-1");

        const agent = yield* frontDoor(socketOf(world.state));
        yield* agent.declare({ frontDoor: "agent", from: { run, agent: implementer } });
        const post = (text: string, request: string) =>
          agent
            .act({ actions: [{ kind: "task_post" as const, task, text }], request })
            .pipe(Effect.map((done) => done[0]?.note ?? ""));
        const followUp = yield* post("The ledger now refuses a second refund.", "agent-1");
        const posts = () =>
          door.taskContext({ task }).pipe(Effect.map((read) => read?.activity.posts ?? []));
        const sent = Arr.findFirst(yield* posts(), (one) => one.id === followUp);
        expect(sent._tag === "Some" && sent.value.actor.kind).toBe("agent");
        expect(sent._tag === "Some" && sent.value.source?.run).toBe(run);

        const handover = () => door.read({ tool: "collie_handover", input: { project } });
        const received = yield* handover();
        expect(received).toContain(followUp);
        expect(received).toContain("The ledger now refuses a second refund.");

        const check = (request: string) =>
          act({ kind: "commitment_check", project, commitment: "c-1", post: followUp }, request);
        expect((yield* check("check-1"))?.state).toBe("applied");
        const twice = yield* check("check-2");
        expect(twice?.state).toBe("applied");
        expect(twice?.note).toContain("already recorded");
        const recorded = yield* handover();
        expect(count(recorded, "The ledger now refuses a second refund.")).toBe(1);
        expect(recorded).toContain(`reply`);

        const consult = yield* post(
          "Consult: may the retention job drop refund receipts after 30 days to save storage?",
          "agent-2",
        );
        expect(yield* handover()).toContain(consult);
        const answer = yield* act(
          {
            kind: "task_post",
            task,
            text: "No. Trade-off: 30 days saves storage but breaks the refund audit; testability and the earlier decision win.",
            about: [consult, decision],
            evidence: run,
          },
          "answer-1",
        );
        expect(answer?.state).toBe("applied");
        const answered = Arr.findFirst(yield* posts(), (one) => one.id === answer?.note);
        expect(answered._tag === "Some" && answered.value.about).toEqual([consult, decision]);
        expect(answered._tag === "Some" && answered.value.source?.run).toBe(run);
        const dangling = yield* act(
          { kind: "task_post", task, text: "See that.", about: ["post-nowhere"] },
          "answer-2",
        );
        expect(dangling?.state).toBe("failed");
        expect(dangling?.note).toContain("post-nowhere");

        yield* act(
          { kind: "commitment_open", project, task: "task-elsewhere", text: "Ship the ledger fix" },
          "open-2",
        );
        const closed = yield* act(
          {
            kind: "commitment_close",
            project,
            commitment: "c-2",
            outcome: "fulfilled",
            text: "Merged.",
          },
          "close-2",
        );
        expect(closed?.task).toBe("task-elsewhere");
        expect(closed?.outcome).toBe("Commitment fulfilled: Ship the ledger fix — Merged.");
        yield* stopHost(world.state);
      }).pipe(Effect.orDie),
    ["attended.workflow.ts"],
  ));
