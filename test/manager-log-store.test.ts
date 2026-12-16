import * as Arr from "effect/Array";
import { expect, test } from "bun:test";
import { Effect, Fiber, FileSystem, Layer, Stream } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { ManagerLog, inverseOf, logPut, managerLogLayer } from "../src/manager-log";
import { logsOwed, offerLogEntry, offerLogsOwed } from "../src/manager-forward";
import { readEnv } from "../src/env";
import { storeLayer } from "../src/store";
import { runEffect } from "./support/effect";
import { boardTableWrites } from "../src/host";

test("a write to nothing but a Manager log wakes the board", () =>
  runEffect(
    Effect.gen(function* () {
      const layer = managerLogLayer.pipe(
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const woke = yield* boardTableWrites.pipe(
          Stream.drop(1),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        const writing = Effect.forEach(Arr.range(1, 50), (n) =>
          Effect.andThen(
            Effect.sleep("20 millis"),
            logPut("p", `r-${n}`, { at: "2026-12-14T00:00:00.000Z", kind: "acted", evidence: [] }),
          ),
        );
        const first = yield* Effect.raceFirst(
          Effect.as(Fiber.join(woke), "woke"),
          Effect.as(writing, "never woke"),
        );
        expect(first).toBe("woke");
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  ));

const T = (n: number) => `2026-12-14T00:00:0${n}.000Z`;

test("a Manager log reads by when each act was done, so an entry that arrives late is placed among its own time, and paging keeps that order", () =>
  runEffect(
    Effect.gen(function* () {
      const layer = managerLogLayer.pipe(
        Layer.provideMerge(storeLayer()),
        Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
        Layer.provideMerge(Reactivity.layer),
      );
      yield* Effect.gen(function* () {
        const log = yield* ManagerLog;
        for (const [request, n] of [
          ["r-1", 2],
          ["r-2", 4],
          ["r-3", 1],
          ["r-4", 3],
        ] as const) {
          yield* logPut("p", request, { at: T(n), kind: "acted", evidence: [] });
        }
        const first = yield* log.page("p", undefined, 2);
        expect(Arr.map(first.entries, (one) => one.at)).toEqual([T(4), T(3)]);
        const rest = yield* log.page("p", first.next, 2);
        expect(Arr.map(rest.entries, (one) => one.at)).toEqual([T(2), T(1)]);
        expect(rest.next).toBeUndefined();
        expect((yield* log.markers).get("p")?.latest).toBe(first.entries[0]?.id);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  ));

test("a Task filed away and back again in one act has nothing to file back", () => {
  const payments = { installation: "inst-1", id: "payments" };
  const books = { installation: "inst-1", id: "books" };
  expect(
    inverseOf(
      {
        kind: "task_file",
        filings: [
          { task: "task-1", project: books },
          { task: "task-1", project: payments },
        ],
      },
      {
        state: "applied",
        filed: [
          {
            task: "task-1",
            result: "filed",
            membership: { project: books, seq: 1 },
            was: payments,
          },
          {
            task: "task-1",
            result: "filed",
            membership: { project: payments, seq: 2 },
            was: books,
          },
        ],
      },
      payments,
      "m-f:0",
    ),
  ).toBeUndefined();
});

test("an outbox keeps every entry written for one request, and keeps one it cannot read instead of dropping it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-manager-outbox-" });
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" });
      const manager = { installation: "inst-away", id: "payments" };
      for (const state of ["failed", "applied"] as const) {
        yield* offerLogEntry(env, "inst-here", manager, "m-1:0", {
          at: T(1),
          kind: "acted",
          evidence: [],
          receipt: { request: "m-1:0", state, note: "" },
        });
      }
      expect(yield* logsOwed(dir, "inst-away")).toBe(2);
      const outbox = `${dir}/forward-log/inst-away`;
      yield* fs.writeFileString(`${outbox}/0-torn.json`, '{"project":"pay');
      yield* offerLogsOwed(env, "inst-away", "inst-here");
      const kept = yield* Effect.forEach(yield* fs.readDirectory(outbox), (name) =>
        fs.readFileString(`${outbox}/${name}`),
      );
      expect(kept).toContain('{"project":"pay');
      expect(kept.length).toBe(3);
    }).pipe(Effect.scoped),
  ));
