import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import { Effect, FileSystem, Layer, Option, Tracer } from "effect";
import { agentsLayer } from "../src/agents";
import { Registry, foundationLayer, registryLayer } from "../src/engine";
import { Herdr } from "../src/herdr";
import { Store, migrate, storeLayer } from "../src/store";
import { TaskContext, activityOf, taskContextLayer } from "../src/task-context";
import type { TaskPost } from "../src/task-context";
import { checklistTickets } from "../src/task-record";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { issued } from "./support/records";

const opens = (dir: string) => {
  const base = Layer.mergeAll(SqliteClient.layer({ filename: `${dir}/host.db` }), Reactivity.layer);
  const store = storeLayer(dir).pipe(Layer.provideMerge(base));
  return taskContextLayer.pipe(Layer.provideMerge(store));
};

const admission = (request: string, run: string, task: string | null = null) => ({
  request,
  run,
  workflow: "proof",
  project: "/work/thing",
  input: {},
  provenance: Rec.empty<string, string>(),
  options: Rec.empty<string, string>(),
  generation: "proof@1",
  execution: `execution-${run}`,
  task,
  parent: null,
});

const makePost = (
  task: string,
  seq: number,
  id: string,
  kind: TaskPost["kind"],
  about: ReadonlyArray<string> = [],
) => {
  const returned: TaskPost = {
    task,
    seq,
    id,
    kind,
    at: `2026-12-01T00:00:${Str.padStart(2, "0")(String(seq % 60))}.000Z`,
    actor: { by: "mk", kind: "human" },
    text: `${kind} #${seq}`,
    source: null,
    about: [...about],
    question: kind === "challenge",
  };
  return returned;
};

const traced = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const queries: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const value = yield* read.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        queries.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    const plans = yield* Effect.forEach(queries, ([query, params]) =>
      sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params),
    );
    const byQuery = Arr.map(queries, ([query], index) => ({
      sql: query,
      plans: Arr.map(plans[index] ?? [], (row) => row.detail),
    }));
    return {
      value,
      sqls: Arr.map(queries, ([query]) => query),
      plans: Arr.map(Arr.flatten(plans), (row) => row.detail),
      byQuery,
    };
  });

test("upgrading a pre-change host.db backfills request_rev and post kind, and queries use their indexes without full scans", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-index-upgrade-" });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store;
        const context = yield* TaskContext;

        yield* store.admit(admission("alpha:ending-one", "run-1"));
        yield* store.admit(admission("beta:ending-two", "run-2"));
        yield* store.admit(admission("gamma:other", "run-3"));

        yield* context.add(makePost("task-1", 1, "p-1", "comment"));
        yield* context.add(makePost("task-1", 2, "p-2", "decision"));
        yield* context.add(makePost("task-1", 3, "p-3", "challenge"));
        yield* context.add(makePost("task-1", 4, "p-4", "resolution", ["p-3"]));
        yield* context.add(makePost("task-1", 5, "p-5", "challenge"));
        yield* context.add(makePost("task-1", 6, "p-6", "comment"));

        const runCols = yield* sql<{ readonly name: string }>`PRAGMA table_xinfo(collie_runs)`;
        yield* sql`DROP INDEX IF EXISTS collie_runs_request_rev`;
        if (Arr.some(runCols, (col) => col.name === "request_rev")) {
          yield* sql`ALTER TABLE collie_runs DROP COLUMN request_rev`;
        }
        const postCols = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_xinfo(collie_task_posts)`;
        yield* sql`DROP INDEX IF EXISTS collie_task_posts_kind`;
        if (Arr.some(postCols, (col) => col.name === "kind")) {
          yield* sql`ALTER TABLE collie_task_posts DROP COLUMN kind`;
        }
        yield* sql`DELETE FROM collie_migrations WHERE migration_id > 67`;

        yield* migrate(undefined);

        const migratedRuns = yield* sql<{
          readonly run: string;
          readonly request_rev: string | null;
        }>`SELECT run, request_rev FROM collie_runs ORDER BY run`;
        expect(migratedRuns).toEqual([
          { run: "run-1", request_rev: "eno-gnidne:ahpla" },
          { run: "run-2", request_rev: "owt-gnidne:ateb" },
          { run: "run-3", request_rev: "rehto:ammag" },
        ]);

        const migratedPosts = yield* sql<{
          readonly id: string;
          readonly kind: string | null;
        }>`SELECT id, kind FROM collie_task_posts WHERE task = 'task-1' ORDER BY seq`;
        expect(migratedPosts).toEqual([
          { id: "p-1", kind: "comment" },
          { id: "p-2", kind: "decision" },
          { id: "p-3", kind: "challenge" },
          { id: "p-4", kind: "resolution" },
          { id: "p-5", kind: "challenge" },
          { id: "p-6", kind: "comment" },
        ]);

        const kindIndexCols = yield* sql<{
          readonly name: string;
        }>`PRAGMA index_info(collie_task_posts_kind)`;
        expect(Arr.map(kindIndexCols, (col) => col.name)).toEqual(["task", "kind", "seq"]);

        const ending = yield* traced(store.requestedEnding(":ending-two"));
        expect(ending.value?.run).toBe("run-2");
        expect(Arr.some(ending.sqls, (query) => /\bLIMIT\s+1\b/i.test(query))).toBe(true);
        expect(Arr.some(ending.plans, Str.includes("collie_runs_request_rev"))).toBe(true);
        expect(Arr.filter(ending.plans, (detail) => /\bSCAN collie_runs\b/.test(detail))).toEqual(
          [],
        );

        const readiness = yield* traced(context.readinessOf(["task-1"]));
        expect(readiness.value.get("task-1")).toEqual({ spec: null, challenges: 1 });
        expect(Arr.some(readiness.plans, Str.includes("collie_task_posts_kind"))).toBe(true);
        expect(
          Arr.filter(readiness.plans, (detail) => /\bSCAN collie_task_posts\b/.test(detail)),
        ).toEqual([]);
        expect(Arr.filter(readiness.plans, Str.includes("TEMP B-TREE"))).toEqual([]);
        expect((yield* issued(context.readinessOf(["task-1"]))).statements).toBe(2);

        const activity = yield* traced(activityOf("task-1", { limit: 2, before: 5 }));
        expect(Arr.map(activity.value.posts, (post) => post.id)).toEqual(["p-3", "p-4"]);
        expect(activity.value.older).toBe(2);
        expect(activity.value.decisions).toEqual(["p-2"]);
        expect(activity.value.unresolved).toEqual(["p-5"]);
        expect(Arr.some(activity.sqls, (query) => /\bLIMIT\s+10000\b/i.test(query))).toBe(false);
        const olderCount = Arr.findFirst(activity.byQuery, ({ sql: query }) =>
          /\bCOUNT\s*\(\s*\*\s*\)/i.test(query),
        );
        expect(Option.isSome(olderCount)).toBe(true);
        if (Option.isSome(olderCount)) {
          expect(
            Arr.some(olderCount.value.plans, Str.includes("COVERING INDEX collie_task_posts_kind")),
          ).toBe(true);
          expect(Arr.some(olderCount.value.plans, Str.includes("PRIMARY KEY"))).toBe(false);
        }
        const taggedQuery = Arr.findFirst(activity.byQuery, ({ sql: query }) =>
          /\bkind\s+IN\b/i.test(query),
        );
        expect(Option.isSome(taggedQuery)).toBe(true);
        if (Option.isSome(taggedQuery)) {
          expect(Arr.some(taggedQuery.value.plans, Str.includes("collie_task_posts_kind"))).toBe(
            true,
          );
        }
        expect(
          Arr.filter(activity.plans, (detail) => /\bSCAN collie_task_posts\b/.test(detail)),
        ).toEqual([]);
        expect(Arr.filter(activity.plans, Str.includes("TEMP B-TREE"))).toEqual([]);
      }).pipe(Effect.provide(opens(dir)));
    }).pipe(Effect.scoped),
  ));

test("Store.requestedEnding matches pre-optimization suffix semantics across edge cases and releaseClaim", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-ending-edges-" });
      yield* Effect.gen(function* () {
        const store = yield* Store;
        yield* store.admit(admission("", "run-empty"));
        yield* store.admit(admission("ab", "run-short"));
        yield* store.admit(admission("one:shared-tail", "run-shared-1"));
        yield* store.admit(admission("two:shared-tail", "run-shared-2"));
        yield* store.admit(admission("other:shared-tail-extra", "run-not-suffix"));
        yield* store.admit(admission("prefix:100%_literal", "run-like"));

        expect((yield* store.requestedEnding(""))?.run).toBe("run-empty");
        expect((yield* store.requestedEnding("b"))?.run).toBe("run-short");
        expect((yield* store.requestedEnding("ab"))?.run).toBe("run-short");
        expect(yield* store.requestedEnding("zab")).toBeNull();
        expect(yield* store.requestedEnding(":missing")).toBeNull();
        expect((yield* store.requestedEnding(":100%_literal"))?.run).toBe("run-like");
        expect(yield* store.requestedEnding(":100XXliteral")).toBeNull();

        const firstShared = yield* store.requestedEnding(":shared-tail");
        expect(["run-shared-1", "run-shared-2"]).toContain(firstShared?.run ?? "");

        yield* store.releaseClaim(firstShared!);
        expect((yield* store.requestedEnding(`:finished:${firstShared!.run}`))?.run).toBe(
          firstShared!.run,
        );
        const secondShared = yield* store.requestedEnding(":shared-tail");
        expect(secondShared?.run).toBe(
          firstShared!.run === "run-shared-1" ? "run-shared-2" : "run-shared-1",
        );

        yield* store.releaseClaim(secondShared!);
        expect(yield* store.requestedEnding(":shared-tail")).toBeNull();
      }).pipe(Effect.provide(opens(dir)));
    }).pipe(Effect.scoped),
  ));

test("readinessOf and activityOf preserve exact challenge counts, decisions, cursors, and older counts across tasks", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-context-edges-" });
      yield* Effect.gen(function* () {
        const context = yield* TaskContext;
        const mixed: ReadonlyArray<TaskPost> = [
          makePost("task-mixed", 1, "m-1", "comment"),
          makePost("task-mixed", 2, "m-2", "run_started"),
          makePost("task-mixed", 3, "m-3", "decision"),
          makePost("task-mixed", 4, "m-4", "challenge"),
          makePost("task-mixed", 5, "m-5", "review"),
          makePost("task-mixed", 6, "m-6", "challenge"),
          makePost("task-mixed", 7, "m-7", "resolution", ["m-3", "m-4"]),
          makePost("task-mixed", 8, "m-8", "decision"),
          makePost("task-mixed", 9, "m-9", "challenge"),
          makePost("task-mixed", 10, "m-10", "answer"),
          makePost("task-mixed", 11, "m-11", "run_ended"),
          makePost("task-mixed", 12, "m-12", "comment"),
        ];
        for (const post of mixed) {
          yield* context.add(post);
        }
        yield* context.add(makePost("task-other", 1, "o-1", "challenge"));
        yield* context.add(makePost("task-other", 2, "o-2", "resolution", ["o-1", "m-6"]));

        const ready = yield* context.readinessOf(["task-mixed", "task-other", "task-empty"]);
        expect(ready.get("task-mixed")).toEqual({ spec: null, challenges: 2 });
        expect(ready.get("task-other")).toEqual({ spec: null, challenges: 0 });
        expect(ready.get("task-empty")).toEqual({ spec: null, challenges: 0 });

        const newest = yield* activityOf("task-mixed", { limit: 4 });
        expect(Arr.map(newest.posts, (post) => post.seq)).toEqual([9, 10, 11, 12]);
        expect(newest.older).toBe(8);
        expect(newest.decisions).toEqual(["m-3", "m-8"]);
        expect(newest.unresolved).toEqual(["m-6", "m-9"]);

        const middle = yield* activityOf("task-mixed", { limit: 4, before: 9 });
        expect(Arr.map(middle.posts, (post) => post.seq)).toEqual([5, 6, 7, 8]);
        expect(middle.older).toBe(4);
        expect(middle.decisions).toEqual(["m-3", "m-8"]);
        expect(middle.unresolved).toEqual(["m-6", "m-9"]);

        const oldest = yield* activityOf("task-mixed", { limit: 10, before: 5 });
        expect(Arr.map(oldest.posts, (post) => post.seq)).toEqual([1, 2, 3, 4]);
        expect(oldest.older).toBe(0);

        const exhausted = yield* activityOf("task-mixed", { limit: 4, before: 1 });
        expect(exhausted.posts).toEqual([]);
        expect(exhausted.older).toBe(0);
        expect(exhausted.decisions).toEqual(["m-3", "m-8"]);
        expect(exhausted.unresolved).toEqual(["m-6", "m-9"]);

        const empty = yield* activityOf("task-empty", { limit: 4 });
        expect(empty).toEqual({ posts: [], older: 0, decisions: [], unresolved: [] });
      }).pipe(Effect.provide(opens(dir)));
    }).pipe(Effect.scoped),
  ));

test("checklistTickets batches registry.history reads instead of issuing an N+1 limit: 1 loop", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const env = rig.pluginEnv();
      const dir = env.stateDir;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(dir, { recursive: true });
      const herdr = new Herdr(env);
      const hosted = registryLayer(dir, { placing: { herdr, env } }).pipe(
        Layer.provideMerge(
          agentsLayer({
            dir,
            env,
            herdr,
            harness: "claude",
            model: "opus",
            permissions: "auto",
            compactAtTokens: 0,
            pollMs: 20,
            collectMs: 60_000,
          }),
        ),
        Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store;
        const registry = yield* Registry;

        for (let i = 0; i < 75; i += 1) {
          const pad = Str.padStart(3, "0")(String(i));
          const run = `run-many-${pad}`;
          yield* store.admit(admission(`req-many-${pad}`, run, "task-many"));
          const sec = Str.padStart(2, "0")(String(i % 60));
          const min = Str.padStart(2, "0")(String(Math.floor(i / 60)));
          yield* sql`UPDATE collie_runs SET admitted = ${`2026-01-01T00:${min}:${sec}.000Z`} WHERE run = ${run}`;
        }

        const planDir = `${dir}/runs/run-many-012/plan`;
        yield* fs.makeDirectory(`${planDir}/issues`, { recursive: true });
        yield* fs.writeFileString(`${planDir}/SPEC.md`, "## Objective\n\nBatched lookup.\n");
        yield* fs.writeFileString(
          `${planDir}/issues/01-alpha.md`,
          "# Alpha\n\n**Blocked by:** none\n**Repo:** .\n\n## Acceptance criteria\n\n- [ ] Alpha holds.\n",
        );
        yield* fs.writeFileString(
          `${planDir}/issues/02-beta.md`,
          "# Beta\n\n**Blocked by:** 01\n**Repo:** .\n\n## Acceptance criteria\n\n- [ ] Beta holds.\n",
        );

        for (let i = 0; i < 30; i += 1) {
          const pad = Str.padStart(3, "0")(String(i));
          const run = `run-none-${pad}`;
          yield* store.admit(admission(`req-none-${pad}`, run, "task-no-plan"));
          yield* sql`UPDATE collie_runs SET admitted = ${`2026-01-01T00:00:${Str.padStart(2, "0")(String(i))}.000Z`} WHERE run = ${run}`;
        }

        const limits: Array<number> = [];
        let views = 0;
        const tracer = Tracer.make({
          span: (options) => {
            if (options.name === "Engine.viewOf") {
              views += 1;
            }
            return new Tracer.NativeSpan(options);
          },
        });
        const countedRegistry = Layer.succeed(Registry)({
          ...registry,
          findHistory: (limit, scope, match) => {
            limits.push(limit);
            return registry.findHistory(limit, scope, match);
          },
        });

        const tickets = yield* checklistTickets(dir, "task-many", null).pipe(
          Effect.provide(countedRegistry),
          Effect.withTracer(tracer),
        );
        expect(tickets).toEqual([
          { id: "1", criteria: ["Alpha holds."] },
          { id: "2", criteria: ["Beta holds."] },
        ]);
        expect(limits.length).toBe(1);
        expect(Arr.every(limits, (limit) => limit >= 25)).toBe(true);
        expect(views).toBe(63);

        limits.length = 0;
        views = 0;
        const none = yield* checklistTickets(dir, "task-no-plan", null).pipe(
          Effect.provide(countedRegistry),
          Effect.withTracer(tracer),
        );
        expect(none).toBeNull();
        expect(limits.length).toBe(1);
        expect(views).toBe(30);
      }).pipe(Effect.provide(hosted));
    }).pipe(Effect.scoped),
  ));
