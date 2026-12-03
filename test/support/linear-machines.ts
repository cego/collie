import * as Arr from "effect/Array";
import { expect } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import type { LinearStandIn } from "./linear-standin";
import type { Side } from "./peers";

export const PAYMENTS = "https://linear.app/cego/project/payments-v2-3f2a1b9c8d7e";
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

export const keyed = (side: Side, linear: LinearStandIn, port: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${side.world.home}/.config/linear`, { recursive: true });
    yield* fs.writeFileString(
      `${side.world.home}/.config/linear/env`,
      `LINEAR_API_KEY=${linear.key}\nLINEAR_API_URL=http://127.0.0.1:${port}/graphql\n`,
    );
  });

export const linkedPayments = (side: Side) =>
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

export const intake = (
  side: Side,
  issue: string,
  project: string,
  extra: ReadonlyArray<string> = [],
) => side.cli(["task", "intake", "--issue", issue, "--project", project, ...extra]);

export const receiptOf = (done: { readonly envelope: { readonly data?: unknown } }) =>
  Schema.decodeUnknownEffect(Receipt)(done.envelope.data).pipe(Effect.orDie);

export const tasksOf = (side: Side) =>
  side.cli(["task", "list"]).pipe(
    Effect.flatMap((listed) => Schema.decodeUnknownEffect(Listed)(listed.envelope.data)),
    Effect.orDie,
    Effect.map(({ tasks }) => tasks),
  );

export const linkedTasks = (side: Side, identifier: string) =>
  Effect.map(tasksOf(side), (tasks) =>
    Arr.filter(tasks, (one) => one.linear?.identifier === identifier),
  );
