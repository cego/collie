import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { Effect, FileSystem, Schema, flow, Result } from "effect";
import { connect } from "../src/host";
import { readEnv } from "../src/env";
import { resetExecutors } from "../src/executors";
import { controlDir } from "../src/compaction";
import { deliveredTo, launchOf } from "./support/records";
import { until } from "./support/host";
import type { World } from "./support/world";
import type { FakeHc } from "./support/fake-hc";

export const encode = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

export const asking = (id: string, questions: ReadonlyArray<unknown>) =>
  encode({
    session_id: "s-1",
    hook_event_name: "PreToolUse",
    tool_name: "AskUserQuestion",
    tool_use_id: id,
    tool_input: { questions },
  });

export const hostedOver = Effect.fn("test.hostedOver")(function* (
  world: World,
  core: FakeHc,
  outputs: ReadonlyArray<unknown>,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = `${world.home}/outputs.json`;
  yield* fs
    .writeFileString(
      file,
      encode(Arr.map(outputs, (one) => one ?? { writes: [], output: null, owed: true })),
    )
    .pipe(Effect.orDie);
  // WARNING: the spawned host inherits this process's environment, so it must own this world's state, never the operator's.
  const set = {
    COLLIE_STATE_DIR: world.state,
    COLLIE_USER_DIR: world.config,
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const before = Rec.fromEntries(Arr.map(Rec.keys(set), (key) => [key, Bun.env[key]] as const));
      Object.assign(Bun.env, set);
      return before;
    }),
    (before) =>
      Effect.sync(() => {
        for (const [key, value] of Rec.toEntries(before)) {
          if (value === undefined) {
            delete Bun.env[key];
          } else {
            Bun.env[key] = value;
          }
        }
      }),
  );
  resetExecutors();
  const env = readEnv({
    COLLIE_ROOT: world.install,
    COLLIE_STATE_DIR: world.state,
    COLLIE_USER_DIR: world.config,
    HOME: world.home,
    COLLIE_CWD: world.project,
    HC_SOCKET: core.socketPath,
  });
  return { env, client: yield* connect(world.state).pipe(Effect.orDie) };
});

export type Client = Effect.Success<ReturnType<typeof connect>>;

export const launchedRun = Effect.fn("test.launchedRun")(function* (world: World, client: Client) {
  const { runId } = yield* client
    .start({ project: world.project, id: "told", request: "start", input: { work: "it" } })
    .pipe(Effect.orDie);
  const launched = (yield* until(
    () => launchOf(world.state, runId, "build"),
    (one) => one !== undefined,
  ))!;
  yield* until(
    () => deliveredTo(world.state, runId),
    (deliveries) =>
      Arr.some(deliveries, (one) => one.cause.kind === "step" && one.state === "acknowledged"),
  );
  return { runId, launched, dir: yield* controlDir(world.state, launched.agent) };
});

export const openOf = (client: Client, runId: string) =>
  until(
    () => client.run({ runId }).pipe(Effect.orDie),
    (view) => Arr.some(view?.waiting ?? [], (one) => one.answer === null),
  ).pipe(Effect.map((view) => Arr.filter(view?.waiting ?? [], (one) => one.answer === null)));
