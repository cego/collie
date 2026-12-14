import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import { frontDoor, socketOf } from "../src/host";
import { openHost, stopHost } from "./support/host";
import { answerLinear, standIn } from "./support/linear-standin";
import { collie, proves } from "./support/world";
import { PAYMENTS } from "./support/linear-machines";

const Started = Schema.Struct({ runId: Schema.String });

test("delivery, blocker and decision events each reach the linked issue once, through a lost reply and a restart; correspondence never does, and a missing key, a refusal or a rate limit leaves the event to send again", () => {
  const linear = standIn();
  const creates = () => Arr.filter(linear.seen, (one) => one.operation === "ProgressCreate").length;
  const asks = () =>
    Arr.filter(linear.seen, (one) => Str.startsWith("Progress")(one.operation)).length;
  return proves(
    "collie-linear-prog-",
    (world) =>
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.sync(() => Bun.serve({ port: 0, fetch: answerLinear(linear) })),
          (one) => Effect.promise(() => one.stop(true)),
        );
        const fs = yield* FileSystem.FileSystem;
        const keyFile = `${world.home}/.config/linear/env`;
        const keyText = `LINEAR_API_KEY=${linear.key}\nLINEAR_API_URL=http://127.0.0.1:${server.port}/graphql\n`;
        yield* fs.makeDirectory(`${world.home}/.config/linear`, { recursive: true });
        yield* fs.writeFileString(keyFile, keyText);
        yield* openHost(world.state);
        let door = yield* frontDoor(socketOf(world.state));
        const act = (request: string, action: Parameters<typeof door.act>[0]["actions"][number]) =>
          door.act({ actions: [action], request }).pipe(Effect.map((done) => done[0]));
        const payments = (yield* act("project-1", { kind: "project_create", name: "Payments" }))
          ?.project;
        expect(
          yield* act("link-1", {
            kind: "project_link_linear",
            project: payments ?? "",
            linear: PAYMENTS,
          }),
        ).toMatchObject({ state: "applied" });
        const task =
          (yield* act("in-1", { kind: "linear_intake", issue: "PAY-1", project: payments ?? "" }))
            ?.task ?? "";
        expect(task).not.toBe("");
        const issue = "issue-3f2a1b9c8d7e-1";
        const onIssue = () => Arr.filter(linear.comments, (one) => one.issue === issue);
        const decision =
          (yield* act("dec-1", {
            kind: "task_decision",
            task,
            text: "Keep receipts 90 days; private: ask Ann",
          }))?.note ?? "";
        const chatter =
          (yield* act("post-1", { kind: "task_post", task, text: "Draft: maybe 60 days?" }))
            ?.note ?? "";
        const blocker =
          (yield* act("chal-1", {
            kind: "task_challenge",
            task,
            decision,
            text: "Finance has not confirmed 90 days",
          }))?.note ?? "";
        const progress = (event: string, text: string, request: string) =>
          collie(world, [
            "task",
            "progress",
            "--task",
            task,
            "--event",
            event,
            "--text",
            text,
            "--request-id",
            request,
          ]);
        const said = "Decided: refund receipts are kept for 90 days.";

        const routine = yield* progress(chatter, "Maybe 60 days", "p-chat");
        expect(routine.envelope.ok).toBe(false);
        expect(routine.envelope.error?.message).toContain("never goes to Linear");
        const leaky = yield* progress(decision, "Collie decided 90 days", "p-leak");
        expect(leaky.envelope.error?.message).toContain("names Collie");
        expect(asks()).toBe(0);

        yield* fs.remove(keyFile);
        const keyless = yield* progress(decision, said, "p-dec-keyless");
        expect(keyless.envelope.error).toMatchObject({ code: "operation_failed" });
        expect(keyless.envelope.error?.message).toContain("LINEAR_API_KEY");
        yield* fs.writeFileString(keyFile, keyText);

        linear.faults.push("forbidden");
        const forbidden = yield* progress(decision, said, "p-dec-forbidden");
        expect(forbidden.envelope.error).toMatchObject({ code: "operation_failed" });
        expect(forbidden.envelope.error?.message).toContain("Fix: use a key");
        linear.faults.push("rate");
        const limited = yield* progress(decision, said, "p-dec-rate");
        expect(limited.envelope.error?.message).toContain("try again after 30 seconds");
        expect(creates()).toBe(0);
        expect((yield* door.taskContext({ task }))?.linear?.progress).toMatchObject([
          { event: decision, state: "failed", url: null, fix: "try again after 30 seconds" },
        ]);

        // WARNING: from here one request id, so a pending answer must carry on rather than replay.
        linear.faults.push("lost");
        const lost = yield* progress(decision, said, "p-dec");
        expect(lost.envelope.error).toMatchObject({ code: "pending" });
        expect(onIssue().length).toBe(1);
        linear.faults.push("rate");
        const unproved = yield* progress(decision, said, "p-dec");
        expect(unproved.envelope.error).toMatchObject({ code: "pending" });
        expect(unproved.envelope.error?.message).toContain("try again after 30 seconds");

        yield* stopHost(world.state);
        const again = yield* progress(decision, said, "p-dec");
        // WARNING: a client of the stopped host fails with its last reconnect error until its next retry.
        door = yield* frontDoor(socketOf(world.state));
        expect(again.envelope).toMatchObject({ ok: true });
        expect(again.envelope.data).toMatchObject({
          state: "linked",
          note: expect.stringContaining("PAY-1 shows this decision"),
        });
        expect((yield* progress(decision, said, "p-dec-2")).envelope).toMatchObject({ ok: true });
        const reworded = yield* progress(decision, "Receipts: 90 days.", "p-dec-3");
        expect(reworded.envelope.error?.message).toContain("other words");
        expect(creates()).toBe(1);
        expect(Arr.map(onIssue(), (one) => one.body)).toEqual([said]);

        linear.organization = { id: "org-other", name: "Other", urlKey: "other" };
        const moved = yield* progress(
          blocker,
          "Waiting on finance to confirm 90 days.",
          "p-block-moved",
        );
        expect(moved.envelope.error?.message).toContain('"Other"');
        linear.organization = { id: "org-cego", name: "CEGO", urlKey: "cego" };
        expect(creates()).toBe(1);
        const blocked = yield* progress(
          blocker,
          "Waiting on finance to confirm 90 days.",
          "p-block",
        );
        expect(blocked.envelope.data).toMatchObject({
          note: expect.stringContaining("PAY-1 shows this blocker"),
        });

        yield* act("res-1", {
          kind: "task_resolve",
          task,
          decision,
          challenge: blocker,
          text: "Finance confirmed",
        });
        expect(
          (yield* progress(blocker, "Waiting on finance to confirm 90 days.", "p-block-2"))
            .envelope,
        ).toMatchObject({ ok: true });
        const settled =
          (yield* act("chal-2", {
            kind: "task_challenge",
            task,
            decision,
            text: "Is 90 days legal?",
          }))?.note ?? "";
        yield* act("res-2", {
          kind: "task_resolve",
          task,
          decision,
          challenge: settled,
          text: "Legal said yes",
        });
        const stale = yield* progress(settled, "Waiting on legal.", "p-settled");
        expect(stale.envelope.error?.message).toContain("already resolved");
        expect(creates()).toBe(2);

        const started = yield* collie(world, [
          "run",
          "start",
          "plain",
          "--task",
          task,
          "--input",
          "note=hi",
        ]);
        const { runId } = yield* Schema.decodeUnknownEffect(Started)(started.envelope.data).pipe(
          Effect.orDie,
        );
        yield* collie(world, ["run", "wait", runId]);
        const shipped = "Shipped: receipts are kept for 90 days.";
        const unmerged = yield* progress(runId, shipped, "p-run");
        expect(unmerged.envelope.error?.message).toContain("no merge recorded");
        expect(
          (yield* collie(world, ["run", "disposition", runId, "--as", "merged", "--ref", "!12"]))
            .envelope,
        ).toMatchObject({ ok: true });
        const delivered = yield* progress(runId, shipped, "p-run-merged");
        expect(delivered.envelope.data).toMatchObject({
          note: expect.stringContaining("PAY-1 shows this delivery"),
        });
        expect((yield* progress(runId, shipped, "p-run-2")).envelope).toMatchObject({ ok: true });

        expect(Arr.map(onIssue(), (one) => one.body)).toEqual([
          said,
          "Waiting on finance to confirm 90 days.",
          shipped,
        ]);
        expect(creates()).toBe(3);
        expect(Arr.filter(linear.seen, (one) => one.authorization !== linear.key)).toEqual([]);

        const board = yield* door.boardFresh();
        const snapshot = board._tag === "Snapshot" ? board : undefined;
        const card = Arr.findFirst(snapshot?.tasks ?? [], (one) => one.id === task);
        expect(Option.getOrUndefined(card)?.linear).toEqual({
          identifier: "PAY-1",
          url: "https://linear.app/cego/issue/PAY-1",
        });
        const project = Arr.findFirst(snapshot?.projects ?? [], (one) => one.id === payments);
        expect(Option.getOrUndefined(project)?.linear).toEqual({
          name: "Payments v2",
          url: PAYMENTS,
        });
        const context = yield* door.taskContext({ task });
        expect(context?.linear).toMatchObject({ identifier: "PAY-1", unreadable: 0 });
        expect(
          Arr.map(context?.linear?.progress ?? [], ({ event, kind, state, text, fix }) => ({
            event,
            kind,
            state,
            text,
            fix,
          })),
        ).toEqual([
          { event: decision, kind: "decision", state: "linked", text: said, fix: null },
          {
            event: blocker,
            kind: "blocker",
            state: "linked",
            text: "Waiting on finance to confirm 90 days.",
            fix: null,
          },
          {
            event: `${runId}:merged`,
            kind: "delivered",
            state: "linked",
            text: shipped,
            fix: null,
          },
        ]);
        expect(
          Arr.every(context?.linear?.progress ?? [], (one) =>
            Str.startsWith("https://linear.app/cego/issue/PAY-1#comment-")(one.url ?? ""),
          ),
        ).toBe(true);
      }),
    ["plain.workflow.ts"],
  );
});
