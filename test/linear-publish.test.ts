import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { stopHost } from "./support/host";
import {
  intake,
  keyed,
  linkedPayments,
  linkedTasks,
  receiptOf,
  tasksOf,
} from "./support/linear-machines";
import { answerLinear, standIn } from "./support/linear-standin";
import { runEffect } from "./support/effect";
import { twoMachines } from "./support/peers";
import type { Side } from "./support/peers";

const queued = (side: Side, instruction: string, project?: string) =>
  side
    .cli([
      "task",
      "create",
      "--instruction",
      instruction,
      ...(project === undefined ? [] : ["--project", project]),
    ])
    .pipe(
      Effect.flatMap(({ envelope }) =>
        Schema.decodeUnknownEffect(Schema.Struct({ task: Schema.String }))(envelope.data),
      ),
      Effect.orDie,
      Effect.map(({ task }) => task),
    );

const publish = (side: Side, task: string, team: string, request: string) =>
  side.cli(["task", "publish", "--task", task, "--team", team, "--request-id", request]);

test("a Task published through a lost reply and a host restart is one Linear issue linked to the same Task, which another Machine's intake opens, and nothing redirects it", () => {
  const linear = standIn();
  const creates = () => Arr.filter(linear.seen, (one) => one.operation === "PublishIssue").length;
  return runEffect(
    twoMachines(
      "collie-linear-pub-",
      (first, second) =>
        Effect.gen(function* () {
          const server = yield* Effect.acquireRelease(
            Effect.sync(() => Bun.serve({ port: 0, fetch: answerLinear(linear) })),
            (one) => Effect.promise(() => one.stop(true)),
          );
          yield* keyed(first, linear, server.port ?? 0);
          yield* keyed(second, linear, server.port ?? 0);
          yield* first.lists([second]);
          expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
          const there = yield* linkedPayments(second);
          const here = yield* linkedPayments(first);
          const standalone = yield* queued(first, "Refund by bank transfer");
          const filed = yield* queued(first, "Say when a duplicate refund arrives", here);

          linear.faults.push("lost");
          const lost = yield* publish(first, standalone, "PAY", "pub-a");
          expect(lost.envelope.error).toMatchObject({ code: "pending" });
          const made = Arr.filter(linear.issues, (one) => one.title === "Refund by bank transfer");
          expect(made.length).toBe(1);
          const issue = made[0]!;
          expect(yield* linkedTasks(first, issue.identifier)).toEqual([]);

          const selected = yield* intake(second, issue.identifier, there);
          expect(selected.envelope).toMatchObject({ ok: true });
          expect((yield* receiptOf(selected)).task).toBe(standalone);
          expect(yield* tasksOf(second)).toEqual([]);

          linear.organization = { id: "org-other", name: "Other", urlKey: "other" };
          const moved = yield* publish(first, standalone, "PAY", "pub-a-moved");
          expect(moved.envelope.ok).toBe(false);
          expect(moved.envelope.error?.message).toContain('"Other"');
          linear.organization = { id: "org-cego", name: "CEGO", urlKey: "cego" };
          const redirected = yield* publish(first, standalone, "OPS", "pub-a-ops");
          expect(redirected.envelope.ok).toBe(false);
          expect(redirected.envelope.error?.message).toContain("cannot be redirected");
          expect(creates()).toBe(1);

          yield* stopHost(first.world.state);
          const again = yield* publish(first, standalone, "PAY", "pub-a");
          expect(again.envelope).toMatchObject({ ok: true });
          expect(creates()).toBe(1);
          expect(Arr.filter(linear.issues, (one) => one.id === issue.id).length).toBe(1);
          const linked = yield* linkedTasks(first, issue.identifier);
          expect(Arr.map(linked, (one) => one.id)).toEqual([standalone]);
          expect(linked[0]?.linear).toEqual({
            workspace: "org-cego",
            issue: issue.id,
            identifier: issue.identifier,
            url: issue.url,
          });
          expect((yield* publish(first, standalone, "PAY", "pub-a")).envelope).toMatchObject({
            ok: true,
          });
          expect((yield* publish(first, standalone, "PAY", "pub-a-2")).envelope).toMatchObject({
            ok: true,
          });
          expect(creates()).toBe(1);

          expect((yield* publish(first, filed, "OPS", "pub-b")).envelope).toMatchObject({
            ok: true,
          });
          const ops = Arr.filter(
            linear.issues,
            (one) => one.title === "Say when a duplicate refund arrives",
          );
          expect(Arr.map(ops, (one) => [one.identifier, one.team, one.project])).toEqual([
            ["OPS-1", "team-ops", linear.projects[0]!.id],
          ]);

          expect(yield* receiptOf(yield* intake(second, issue.identifier, there))).toMatchObject({
            task: standalone,
          });
          expect(yield* receiptOf(yield* intake(first, issue.identifier, here))).toMatchObject({
            task: standalone,
          });
          expect(Arr.map(yield* linkedTasks(first, issue.identifier), (one) => one.id)).toEqual([
            standalone,
          ]);
          expect(yield* tasksOf(second)).toEqual([]);
          expect(Arr.filter(linear.seen, (one) => one.authorization !== linear.key)).toEqual([]);
        }),
      [],
    ),
  );
});

test("Linear Task publication refuses Collie-leaking text in title or description before creating or reserving an issue, and succeeds once clean", () => {
  const linear = standIn();
  const creates = () => Arr.filter(linear.seen, (one) => one.operation === "PublishIssue").length;
  return runEffect(
    twoMachines(
      "collie-linear-pub-public-text-",
      (first) =>
        Effect.gen(function* () {
          const server = yield* Effect.acquireRelease(
            Effect.sync(() => Bun.serve({ port: 0, fetch: answerLinear(linear) })),
            (one) => Effect.promise(() => one.stop(true)),
          );
          yield* keyed(first, linear, server.port ?? 0);
          const before = linear.issues.length;
          const task = yield* queued(
            first,
            "Investigate run-0036fe24 timeout in Collie payout worker",
          );

          const defaultLeak = yield* publish(first, task, "PAY", "pub-leak-default");
          expect(defaultLeak.envelope.ok).toBe(false);
          expect(defaultLeak.envelope.error?.message).toContain('"run-0036fe24"');
          expect(defaultLeak.envelope.error?.message).toContain('"Collie"');
          expect(creates()).toBe(0);
          expect(linear.issues).toHaveLength(before);

          const titleLeak = yield* first.cli([
            "task",
            "publish",
            "--task",
            task,
            "--team",
            "PAY",
            "--title",
            "Fix run-0036fe24 payout timeout",
            "--description",
            "Retry bank transfers after gateway timeouts.",
            "--request-id",
            "pub-leak-title",
          ]);
          expect(titleLeak.envelope.ok).toBe(false);
          expect(titleLeak.envelope.error?.message).toContain('"run-0036fe24"');
          expect(creates()).toBe(0);
          expect(linear.issues).toHaveLength(before);

          const descriptionLeak = yield* first.cli([
            "task",
            "publish",
            "--task",
            task,
            "--team",
            "PAY",
            "--title",
            "Retry bank transfers after gateway timeouts",
            "--description",
            "Confirm the fix with collie verify before shipping.",
            "--request-id",
            "pub-leak-description",
          ]);
          expect(descriptionLeak.envelope.ok).toBe(false);
          expect(descriptionLeak.envelope.error?.message).toContain('"collie verify"');
          expect(creates()).toBe(0);
          expect(linear.issues).toHaveLength(before);

          const clean = yield* first.cli([
            "task",
            "publish",
            "--task",
            task,
            "--team",
            "PAY",
            "--title",
            "Retry bank transfers after gateway timeouts",
            "--description",
            "Add bounded retries with exponential backoff when the bank gateway times out.",
            "--request-id",
            "pub-clean",
          ]);
          expect(clean.envelope.ok).toBe(true);
          expect(creates()).toBe(1);
          expect(linear.issues).toHaveLength(before + 1);
          const created = linear.issues.at(-1);
          expect(created?.title).toBe("Retry bank transfers after gateway timeouts");
          expect(created?.description).toBe(
            "Add bounded retries with exponential backoff when the bank gateway times out.",
          );
        }),
      [],
    ),
  );
});
