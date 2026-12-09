import { expect, test } from "bun:test";
import { Effect, Option } from "effect";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Str from "effect/String";
import { connect } from "../src/host";
import { isSettled, usageFor } from "../src/lifecycle";
import { toolNamed } from "../src/tools";
import { until } from "./support/host";
import { hosted, hostedRun } from "./support/hosted";
import { recordsAt } from "./support/records";

test("local answers preserve native answer content, offers and Flow after mutations", () =>
  hosted(
    "collie-local-answer-",
    ({ world, env }) =>
      Effect.gen(function* () {
        const client = yield* connect(world.state);
        const started = yield* client.start({
          project: world.project,
          id: "offered",
          request: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
          input: { note: "compare answers" },
        });
        const runId = started.runId;
        yield* until(
          () => client.run({ runId }),
          (view) => view !== null && isSettled(view),
        );
        yield* until(
          () => client.progress({ runId }),
          (progress) =>
            progress !== null &&
            !Arr.some(progress.ready.missing, (one) => one.fact === "succeeded"),
        );
        const local = yield* client.read({ tool: "collie_run", input: { run: runId } });
        const native = yield* toolNamed("collie_run")!.call(env, { run: runId });
        expect(local).toBe(native);
        expect(local).toContain("grade-it");
        expect(local).toContain("look-again");
        expect(local).toContain("### Flow");

        const children: Array<string> = [];
        for (const name of ["older", "newer"]) {
          const child = yield* client.start({
            project: world.project,
            id: "hello",
            parent: runId,
            request: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
            input: { name },
          });
          children.push(child.runId);
          yield* until(
            () => client.run({ runId: child.runId }),
            (view) => view !== null && isSettled(view),
          );
        }
        const withChildren = yield* toolNamed("collie_run")!.call(env, { run: runId });
        expect(Option.getOrThrow(Str.indexOf(children[1]!)(withChildren))).toBeLessThan(
          Option.getOrThrow(Str.indexOf(children[0]!)(withChildren)),
        );
        expect(yield* client.read({ tool: "collie_run", input: { run: runId } })).toBe(
          withChildren,
        );

        // WARNING: The grandchild sits in a Task of its own, as implement does under self-improve's plan.
        const grandchild = yield* client.start({
          project: world.project,
          id: "hello",
          parent: children[0]!,
          taskLabel: "grandchild",
          request: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
          input: { name: "grandchild" },
        });
        yield* until(
          () => client.run({ runId: grandchild.runId }),
          (view) => view !== null && isSettled(view),
        );
        const withGrandchild = yield* client.read({ tool: "collie_run", input: { run: runId } });
        expect(withGrandchild).toContain(`child Run ${grandchild.runId}:`);
        expect(withGrandchild).toBe(yield* toolNamed("collie_run")!.call(env, { run: runId }));
        const metrics = yield* usageFor(env, runId);
        expect(metrics.ok && Arr.map(metrics.value.children ?? [], (one) => one.runId)).toEqual(
          expect.arrayContaining([...children, grandchild.runId]),
        );

        const waiting = yield* hostedRun(world, "control freshness");
        for (const set of [true, false]) {
          yield* client.control({
            runId: waiting.id,
            control: "hold",
            set,
            request: `hold-${set}`,
          });
          expect(yield* client.read({ tool: "collie_run", input: { run: waiting.id } })).toContain(
            `"actions":["${set ? "release" : "hold"}","stop"]`,
          );
          // WARNING: a release returns before its wake, which enters the wait step again.
          yield* until(
            () => toolNamed("collie_run")!.call(env, { run: waiting.id }),
            (answer) =>
              Arr.filter(Str.split("\n")(answer), (line) => line === "- wait").length ===
              (set ? 1 : 2),
          );
          yield* until(
            () => client.run({ runId: waiting.id }),
            (view) => view?.status.status === "suspended",
          );
          const read = yield* client.read({ tool: "collie_run", input: { run: waiting.id } });
          expect(read).toBe(yield* toolNamed("collie_run")!.call(env, { run: waiting.id }));
        }
        expect(yield* client.read({ tool: "collie_run", input: { run: "absent" } })).toContain(
          'No Run "absent"',
        );
        expect(yield* client.read({ tool: "collie_run", input: { run: 3 } })).toContain(
          "InvalidInput",
        );
      }).pipe(Effect.provide(recordsAt(world.state))),
    [
      "offered.workflow.ts",
      "graded.workflow.ts",
      "hello.workflow.ts",
      "proof.workflow.ts",
      "helper.ts",
      "notes.md",
    ],
  ));
