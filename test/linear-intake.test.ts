import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import { stopHost, until } from "./support/host";
import { answerLinear, standIn } from "./support/linear-standin";
import type { LinearStandIn } from "./support/linear-standin";
import { runEffect } from "./support/effect";
import { listening, listenerPort, twoMachines } from "./support/peers";
import type { Side } from "./support/peers";

const PAYMENTS = "https://linear.app/cego/project/payments-v2-3f2a1b9c8d7e";
const Receipt = Schema.Struct({ installation: Schema.String, task: Schema.String });
const Listed = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      instruction: Schema.optionalKey(Schema.String),
      linear: Schema.optionalKey(
        Schema.Struct({
          workspace: Schema.String,
          issue: Schema.String,
          identifier: Schema.String,
          url: Schema.String,
        }),
      ),
    }),
  ),
});

const keyed = (side: Side, linear: LinearStandIn, port: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${side.world.home}/.config/linear`, { recursive: true });
    yield* fs.writeFileString(
      `${side.world.home}/.config/linear/env`,
      `LINEAR_API_KEY=${linear.key}\nLINEAR_API_URL=http://127.0.0.1:${port}/graphql\n`,
    );
  });

const linkedPayments = (side: Side) =>
  Effect.gen(function* () {
    const made = yield* side.cli(["project", "create", "--name", "Payments"]);
    const { project } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ project: Schema.String }),
    )(made.envelope.data).pipe(Effect.orDie);
    const linked = yield* side.cli([
      "project",
      "link-linear",
      "--project",
      project,
      "--linear",
      PAYMENTS,
    ]);
    expect(linked.envelope.ok).toBe(true);
    return project;
  });

const intake = (side: Side, issue: string, project: string, extra: ReadonlyArray<string> = []) =>
  side.cli(["task", "intake", "--issue", issue, "--project", project, ...extra]);

const receiptOf = (done: { readonly envelope: { readonly data?: unknown } }) =>
  Schema.decodeUnknownEffect(Receipt)(done.envelope.data).pipe(Effect.orDie);

const linkedTasks = (side: Side, identifier: string) =>
  side.cli(["task", "list"]).pipe(
    Effect.flatMap((listed) => Schema.decodeUnknownEffect(Listed)(listed.envelope.data)),
    Effect.orDie,
    Effect.map(({ tasks }) => Arr.filter(tasks, (one) => one.linear?.identifier === identifier)),
  );

test("an issue selected on two paired Machines at once opens one owner-qualified Task, a distinct outcome is a second, and an unreachable authority answers pending", () => {
  const linear = standIn();
  return runEffect(
    twoMachines(
      "collie-linear-in-",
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

          const [mine, theirs] = yield* Effect.all(
            [intake(first, "PAY-1", here), intake(second, "PAY-1", there)],
            { concurrency: "unbounded" },
          );
          expect(mine.envelope).toMatchObject({ ok: true });
          expect(theirs.envelope).toMatchObject({ ok: true });
          const original = yield* receiptOf(mine);
          expect(yield* receiptOf(theirs)).toEqual(original);
          const owned = [
            ...(yield* linkedTasks(first, "PAY-1")),
            ...(yield* linkedTasks(second, "PAY-1")),
          ];
          expect(Arr.map(owned, (one) => one.id)).toEqual([original.task]);
          expect(owned[0]?.linear).toEqual({
            workspace: "org-cego",
            issue: "issue-3f2a1b9c8d7e-1",
            identifier: "PAY-1",
            url: "https://linear.app/cego/issue/PAY-1",
          });
          expect(owned[0]?.instruction).toContain("PAY-1 Payments work 1");

          const distinct = ["--distinct", "--request-id", "d-1"];
          const separate = yield* receiptOf(yield* intake(first, "PAY-1", here, distinct));
          expect(separate.task).not.toBe(original.task);
          expect(yield* receiptOf(yield* intake(first, "PAY-1", here, distinct))).toEqual(separate);
          expect(Arr.map(yield* linkedTasks(first, "PAY-1"), (one) => one.id)).toContain(
            separate.task,
          );
          expect(yield* receiptOf(yield* intake(first, "PAY-1", here))).toEqual(original);
          expect(yield* receiptOf(yield* intake(second, "PAY-1", there))).toEqual(original);

          const relinked = yield* first.cli([
            "project",
            "link-linear",
            "--project",
            here,
            "--linear",
            "9a8b7c6d5e4f",
          ]);
          expect(relinked.envelope.ok).toBe(true);
          expect(Arr.map(yield* linkedTasks(first, "PAY-1"), (one) => one.id)).toContain(
            separate.task,
          );

          const port = yield* listenerPort(first, second);
          yield* stopHost(second.world.state);
          yield* until(
            () => listening(port),
            (open) => !open,
          );
          const away = yield* intake(first, "PAY-2", here);
          expect(away.envelope.ok).toBe(false);
          expect(away.envelope.error?.message).toContain("pending");
          expect(yield* linkedTasks(first, "PAY-2")).toEqual([]);

          yield* second.cli(["machine", "list"]);
          yield* until(
            () => listening(port),
            (open) => open,
          );
          const back = yield* intake(first, "PAY-2", here);
          expect(back.envelope.ok).toBe(true);
          const taken = yield* receiptOf(back);
          expect(
            Arr.map(
              [...(yield* linkedTasks(first, "PAY-2")), ...(yield* linkedTasks(second, "PAY-2"))],
              (one) => one.id,
            ),
          ).toEqual([taken.task]);
          expect(Arr.filter(linear.seen, (one) => one.authorization !== linear.key)).toEqual([]);
        }),
      [],
    ),
  );
});
