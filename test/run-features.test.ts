import { Effect, FileSystem, Schema } from "effect";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { setSetting } from "../src/config";
import { connect } from "../src/host";
import { isSettled } from "../src/lifecycle";
import { RunFeatures, featuresOf } from "../src/run-features";
import { hosted } from "./support/hosted";
import { until } from "./support/host";
import { hostRecords } from "./support/records";

test("a Run started now, and one started from it, record that their follow-up rounds get a delta and their marked checks run before review, and that a renovation claims what Assess names", () =>
  hosted("hw-features-", ({ world }) =>
    Effect.gen(function* () {
      const client = yield* connect(world.state).pipe(Effect.orDie);
      const started = yield* client
        .start({
          project: world.project,
          id: "hello",
          request: "features",
          input: { name: "features" },
        })
        .pipe(Effect.orDie);
      const child = yield* client
        .start({
          project: world.project,
          id: "hello",
          request: "features-child",
          input: { name: "" },
          parent: started.runId,
        })
        .pipe(Effect.orDie);
      for (const runId of [started.runId, child.runId]) {
        expect(yield* hostRecords(world.state, featuresOf(runId))).toEqual({
          review_delta: true,
          before_review: true,
          renovate_claims: true,
        });
        yield* until(
          () => client.run({ runId }).pipe(Effect.orDie),
          (view) => view !== null && isSettled(view),
        );
      }
    }),
  ));

test("a workflow declaring slices records the Slice path and another records nothing", () =>
  hosted("hw-features-slices-", ({ world }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const hello = yield* fs
        .readFileString(`${import.meta.dir}/fixtures/workflows/hello.workflow.ts`)
        .pipe(Effect.orDie);
      yield* fs
        .writeFileString(
          `${world.user}/sliced.workflow.ts`,
          Str.replace('id: "hello",', 'id: "sliced",\n  slices: true,')(hello),
        )
        .pipe(Effect.orDie);
      const client = yield* connect(world.state).pipe(Effect.orDie);
      const start = (id: string, request: string) =>
        client
          .start({ project: world.project, id, request, input: { name: "" } })
          .pipe(Effect.orDie);
      // WARNING: slice_path is set as a host from before the switch-over left it, and is read past.
      yield* setSetting(world.config, "slice_path", "off", "2026-12-01T00:00:00.000Z");
      const on = yield* start("sliced", "slices-on");
      const other = yield* start("hello", "slices-other");
      expect(yield* hostRecords(world.state, featuresOf(on.runId))).toMatchObject({ slices: true });
      expect(yield* hostRecords(world.state, featuresOf(other.runId))).not.toHaveProperty("slices");
      for (const runId of [on.runId, other.runId]) {
        yield* until(
          () => client.run({ runId }).pipe(Effect.orDie),
          (view) => view !== null && isSettled(view),
        );
      }
    }),
  ));

test("features an earlier release recorded still read, their retired keys read past", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const read = Schema.decodeUnknownEffect(Schema.fromJsonString(RunFeatures));
      expect(
        yield* read(
          '{"review_delta":true,"findings_ledger":true,"inline_plan":true,"agent_sessions":"ticket","before_review":true,"slices":true}',
        ),
      ).toEqual({ review_delta: true, before_review: true, slices: true });
    }),
  ));
