import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { storeLayer } from "../src/store";
import { TaskContext, contextMark, contextMarks, taskContextLayer } from "../src/task-context";
import { runEffect } from "./support/effect";

test("a tick moves a Task's mark alike when the board reads one Task or a batch", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-task-marks-" });
      const store = storeLayer(dir).pipe(
        Layer.provideMerge(SqliteClient.layer({ filename: `${dir}/host.db` })),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const before = yield* contextMark("task-a");
        yield* TaskContext.use((context) =>
          context.tick({
            task: "task-a",
            request: "tick-1",
            ticket: "1",
            criterion: "A refund is made once.",
            key: "a refund is made once.",
            ticked: 1,
            name: "Desktop",
            origin: "desktop",
            at: "2026-12-10T00:00:00.000Z",
          }),
        );
        const one = yield* contextMark("task-a");
        expect(one).toBeGreaterThan(before);
        expect((yield* contextMarks(["task-a", "task-b"])).get("task-a")).toBe(one);
      }).pipe(Effect.provide(taskContextLayer.pipe(Layer.provideMerge(store))));
    }),
  ));
