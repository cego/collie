import * as Str from "effect/String";
import { expect } from "bun:test";
import { Effect, FileSystem, Schema } from "effect";
import type { Side } from "./support/peers";
import { act } from "./manager.test-utils";

export const Started = Schema.Struct({ runId: Schema.String });

export const installationOf = (side: Side) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(`${side.world.state}/installation`),
  ).pipe(Effect.map(Str.trim), Effect.orDie);

export const logOf = (side: Side) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(`${side.world.state}/host.log`),
  ).pipe(Effect.orElseSucceed(() => ""));

export const managed = (side: Side, name: string) =>
  Effect.gen(function* () {
    const project =
      (yield* act(side.world, { kind: "project_create", name }, `p-${name}`))?.project ?? "";
    const terminal = `collie-manager-${project}`;
    side.core.reportedOnly([terminal]);
    yield* act(side.world, { kind: "manager_open", project }, `open-${name}`);
    yield* side.core.report(terminal, "idle");
    return { project, terminal };
  });

export const choiceOn = (side: Side, task: string) =>
  Effect.gen(function* () {
    const started = yield* side.cli([
      "run",
      "start",
      "asks",
      "--task",
      task,
      "--input",
      "goal=refunds",
    ]);
    expect(started.envelope.error).toBeUndefined();
    const { runId } = yield* Schema.decodeUnknownEffect(Started)(started.envelope.data).pipe(
      Effect.orDie,
    );
    return runId;
  });

export const taskIn = (
  side: Side,
  project: { readonly installation: string; readonly id: string },
  n: string,
) =>
  Effect.gen(function* () {
    const task =
      (yield* act(side.world, { kind: "create_task", instruction: `Refunds ${n}` }, `t-${n}`))
        ?.task ?? "";
    const filed = yield* act(
      side.world,
      { kind: "task_file", filings: [{ task, project }] },
      `f-${n}`,
    );
    expect(filed?.state).toBe("applied");
    return task;
  });

export const linked = (first: Side, second: Side) =>
  Effect.gen(function* () {
    yield* second.cli(["machine", "list"]);
    yield* first.lists([second]);
    expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
    return yield* installationOf(second);
  });
