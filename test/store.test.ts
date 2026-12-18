// WARNING: Real SQLite in a real file: durability and atomicity cannot be answered in a map.
import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { Deferred, Effect, Fiber, FileSystem, Layer, Schema, Stream } from "effect";
import type { Path } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { ARCHIVE } from "../src/archive";
import { RunModel, runModelLayer } from "../src/run-model";
import { RUNS, Store, migrate, storeLayer } from "../src/store";
import { TaskSchema, Tasks, tasksLayer } from "../src/task";
import { RunReport } from "../src/board-model";
import { runEffect } from "./support/effect";
import { isVersionProbe } from "./support/records";

const ReportJson = Schema.fromJsonString(RunReport);

const opens = (file: string) =>
  storeLayer().pipe(
    Layer.provideMerge(
      SqliteClient.layer({ filename: file }).pipe(Layer.provideMerge(Reactivity.layer)),
    ),
  );

const admission = (
  request: string,
  run: string,
  input: Record<string, string>,
  belongs?: { readonly task?: string; readonly parent?: string },
) => ({
  request,
  run,
  workflow: "proof",
  project: "/work/thing",
  input,
  provenance: Rec.fromEntries(Arr.map(Rec.keys(input), (name) => [name, "typed"] as const)),
  options: {},
  generation: "proof@1",
  execution: `execution-${run}`,
  task: belongs?.task ?? null,
  parent: belongs?.parent ?? null,
});

const onStore = <A, E>(
  prefix: string,
  body: Effect.Effect<A, E, Store | SqlClient.SqlClient | FileSystem.FileSystem | Path.Path>,
) =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix });
      return yield* body.pipe(Effect.provide(opens(`${dir}/host.db`)));
    }).pipe(Effect.scoped),
  );

test("only reports still owed are selected, including an unfinished Task closure", () =>
  onStore(
    "collie-store-reports-",
    Effect.gen(function* () {
      const store = yield* Store;
      const sql = yield* SqlClient.SqlClient;
      const placing = '{"from":"/work","taskLabel":null,"closes":"reported"}';
      for (const run of ["unreported", "closing", "closed", "requested", "ordinary"]) {
        yield* store.admit({
          ...admission(run, run, {}),
          placing:
            run === "ordinary"
              ? undefined
              : run === "requested"
                ? '{"from":"/work","taskLabel":null,"requestedBy":{"run":"parent","agent":"a","machine":{"installation":"here","name":"here"}}}'
                : placing,
        });
      }
      const report = {
        state: "undelivered" as const,
        at: "2026-11-11T00:00:00Z",
        note: "gone",
        closed: false,
      };
      yield* store.reported("closing", report);
      yield* store.reported("closed", { ...report, closed: true });
      expect(Arr.map(yield* store.reportsPending, (row) => row.run).sort()).toEqual([
        "closing",
        "requested",
        "unreported",
      ]);
      yield* store.reported("requested", report);
      yield* store.reported("closing", { ...report, closed: true });
      expect(Arr.map(yield* store.reportsPending, (row) => row.run)).toEqual(["unreported"]);
      expect(yield* Schema.decodeEffect(ReportJson)((yield* store.run("closed"))!.report!)).toEqual(
        { ...report, closed: true },
      );
      const plan = yield* sql<{
        detail: string;
      }>`EXPLAIN QUERY PLAN SELECT run FROM collie_runs WHERE report_pending = 1 ORDER BY admitted, run`;
      expect(Arr.some(plan, (row) => Str.includes("collie_runs_reports")(row.detail))).toBe(true);
    }),
  ));

test("reports are imported once on upgrade and remain authoritative after restart", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-report-import-" });
      const file = `${dir}/host.db`;
      yield* Effect.gen(function* () {
        const store = yield* Store;
        const sql = yield* SqlClient.SqlClient;
        for (const run of ["closed", "missing", "torn"]) {
          yield* store.admit({
            ...admission(run, run, {}),
            placing: '{"from":"/work","taskLabel":null,"closes":"reported"}',
          });
        }
        yield* sql`DROP TRIGGER IF EXISTS collie_runs_sync_insert`;
        yield* sql`DROP TRIGGER IF EXISTS collie_runs_sync_checkout`;
        yield* sql`DROP TRIGGER IF EXISTS collie_tasks_sync_insert`;
        yield* sql`DROP INDEX collie_runs_reports`;
        yield* sql`ALTER TABLE collie_runs DROP COLUMN report_pending`;
        yield* sql`ALTER TABLE collie_runs DROP COLUMN report`;
        yield* sql`DROP TABLE IF EXISTS collie_run_usage_totals`;
        yield* sql`DROP TABLE IF EXISTS collie_run_usage_events`;
        yield* sql`DROP TABLE IF EXISTS collie_run_recovery_state`;
        yield* sql`DROP TABLE IF EXISTS collie_run_card_latest`;
        yield* sql`DROP TABLE IF EXISTS collie_run_step_state`;
        yield* sql`DROP TABLE IF EXISTS collie_run_verifications_latest`;
        yield* sql`DROP TABLE IF EXISTS collie_run_blobs`;
        yield* sql`DROP TABLE collie_step_times`;
        yield* sql`DROP TABLE collie_controls`;
        yield* sql`DROP TABLE collie_run_activity`;
        yield* sql`DROP TABLE collie_run_facts`;
        yield* sql`DROP TABLE collie_run_lines`;
        yield* sql`DROP TABLE collie_watches`;
        yield* sql`DROP TABLE collie_narrative_work`;
        yield* sql`DROP TABLE collie_narratives`;
        yield* sql`DROP TABLE collie_artefact_index`;
        yield* sql`DROP TABLE collie_artefact_registrations`;
        yield* sql`DROP TABLE collie_artefact_receipts`;
        yield* sql`DROP TABLE collie_artefact_revisions`;
        yield* sql`DROP TABLE collie_artefacts`;
        yield* sql`DROP TABLE collie_cards`;
        yield* sql`DROP TABLE collie_merge_requests`;
        yield* sql`DROP TABLE collie_forge_logins`;
        yield* sql`DROP TABLE collie_module_revisions`;
        yield* sql`DROP TABLE collie_branches`;
        yield* sql`DROP TABLE collie_connections`;
        yield* sql`DROP TABLE collie_projects`;
        yield* sql`DROP TABLE collie_task_specs`;
        yield* sql`DROP TABLE collie_task_pins`;
        yield* sql`DROP TABLE collie_task_posts`;
        yield* sql`DELETE FROM collie_migrations WHERE migration_id >= 19`;
      }).pipe(Effect.provide(opens(file)));
      const original = {
        state: "delivered" as const,
        at: "2026-11-11T00:00:00Z",
        note: "before upgrade",
        closed: true,
      };
      for (const run of ["closed", "torn"]) {
        yield* fs.makeDirectory(`${dir}/runs/${run}`, { recursive: true });
      }
      yield* fs.writeFileString(
        `${dir}/runs/closed/report.json`,
        yield* Schema.encodeEffect(ReportJson)(original),
      );
      yield* fs.writeFileString(`${dir}/runs/torn/report.json`, '{"state":');
      const layer = storeLayer(dir).pipe(
        Layer.provideMerge(
          SqliteClient.layer({ filename: file }).pipe(Layer.provideMerge(Reactivity.layer)),
        ),
      );
      yield* Effect.gen(function* () {
        const store = yield* Store;
        expect(
          yield* Schema.decodeEffect(ReportJson)((yield* store.run("closed"))!.report!),
        ).toEqual(original);
        expect(Arr.map(yield* store.reportsPending, (row) => row.run).sort()).toEqual([
          "missing",
          "torn",
        ]);
        yield* store.reported("closed", { ...original, note: "after upgrade" });
      }).pipe(Effect.provide(layer));
      yield* fs.writeFileString(
        `${dir}/runs/closed/report.json`,
        yield* Schema.encodeEffect(ReportJson)({ ...original, closed: false }),
      );
      yield* Effect.gen(function* () {
        const store = yield* Store;
        expect(
          (yield* Schema.decodeEffect(ReportJson)((yield* store.run("closed"))!.report!)).note,
        ).toBe("after upgrade");
        expect(Arr.map(yield* store.reportsPending, (row) => row.run).sort()).toEqual([
          "missing",
          "torn",
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("a request claims one run, and claiming it again is that same run", () =>
  onStore(
    "collie-store-claim-",
    Effect.gen(function* () {
      const store = yield* Store;
      const first = yield* store.admit(admission("req-1", "run-a", { note: "once" }));
      expect(first.fresh).toBe(true);
      expect(first.row.run).toBe("run-a");

      const again = yield* store.admit(admission("req-1", "run-b", { note: "once" }));
      expect(again.fresh).toBe(false);
      expect(again.row.run).toBe("run-a");
      expect(again.row.execution).toBe("execution-run-a");
      expect(Arr.map(yield* store.runs, (row) => row.run)).toEqual(["run-a"]);
    }),
  ));

test("claims of one request that arrive together settle on one run", () =>
  onStore(
    "collie-store-concurrent-",
    Effect.gen(function* () {
      const store = yield* Store;
      const claimed = yield* Effect.all(
        Arr.map(["a", "b", "c", "d"], (suffix) =>
          store.admit(admission("req-1", `run-${suffix}`, { note: "once" })),
        ),
        { concurrency: "unbounded" },
      );
      expect(new Set(Arr.map(claimed, (one) => one.row.run)).size).toBe(1);
      expect(Arr.filter(claimed, (one) => one.fresh)).toHaveLength(1);
      expect(yield* store.runs).toHaveLength(1);
    }),
  ));

test("a request reused with other arguments is refused, and what it claimed is untouched", () =>
  onStore(
    "collie-store-conflict-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-1", "run-a", { note: "first" }));
      const refused = yield* store
        .admit(admission("req-1", "run-b", { note: "second" }))
        .pipe(Effect.flip);
      expect(refused._tag).toBe("RequestConflict");
      expect(refused.request).toBe("req-1");

      const held = yield* store.runs;
      expect(held).toHaveLength(1);
      expect(held[0]?.run).toBe("run-a");
      expect(held[0]?.input).toContain("first");
    }),
  ));

test("a request reused with other host options, another Task or another parent is refused", () =>
  onStore(
    "collie-store-arguments-",
    Effect.gen(function* () {
      const store = yield* Store;
      const first = {
        ...admission("req-1", "run-a", { note: "same" }),
        options: { branch: "one" },
      };
      yield* store.admit(first);
      for (const changed of [
        { ...first, options: { branch: "two" } },
        { ...first, task: "task-7" },
        { ...first, parent: "run-parent" },
      ]) {
        const refused = yield* store.admit({ ...changed, run: "run-b" }).pipe(Effect.flip);
        expect(refused._tag).toBe("RequestConflict");
      }
      yield* store.place("run-a", { checkout: "{}", task: "task-new" });
      expect((yield* store.admit({ ...first, run: "run-b" })).fresh).toBe(false);
    }),
  ));

test("an answer under a request already used for another answer is refused", () =>
  onStore(
    "collie-store-answer-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-1", "run-a", { note: "asks" }));
      yield* store.asking({ run: "run-a", decision: "go", prompt: "Go?", options: ["yes", "no"] });
      const answer = { run: "run-a", decision: "go", request: "ans-1" };
      expect((yield* store.settle({ ...answer, value: "no" }))._tag).toBe("accepted");
      expect((yield* store.settle({ ...answer, value: "no" }))._tag).toBe("repeat");
      const changed = yield* store.settle({ ...answer, value: "yes" });
      expect(changed._tag === "refused" && changed.reason).toContain('"no"');
      expect((yield* store.asked("run-a"))[0]?.answer).toBe("no");
    }),
  ));

const human = { origin: "desktop" as const, requestId: "steer-1" };
const agentOn = (run: string, agent: string) => ({
  origin: "agent" as const,
  requestId: `ans-${agent}`,
  from: { run, agent },
});

test("a supersede and an answer racing on one question: whichever lands first stands", () =>
  onStore(
    "collie-store-supersede-race-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-1", "run-a", { note: "asks" }));
      const supersede = (decision: string) =>
        store.supersede({
          run: "run-a",
          decision,
          cause: "delivery-1",
          actor: human,
          agent: "planner",
        });
      const answer = (decision: string) =>
        store.settle({ run: "run-a", decision, value: "yes", request: `ans-${decision}` });

      yield* store.asking({ run: "run-a", decision: "q1", prompt: "Go?", options: ["yes"] });
      const [superseded, refused] = yield* Effect.all([supersede("q1"), answer("q1")], {
        concurrency: "unbounded",
      });
      expect(superseded._tag).toBe("accepted");
      expect(refused._tag === "refused" && refused.reason).toContain("superseded");
      expect(refused._tag === "refused" && refused.reason).toContain("delivery-1");
      const [q1] = yield* store.asked("run-a");
      expect(q1).toMatchObject({
        answer: null,
        cause: "delivery-1",
        messaged: [{ agent: "planner" }],
      });
      expect(q1?.superseded).not.toBeNull();
      expect(q1?.superseder).toEqual(human);

      yield* store.asking({ run: "run-a", decision: "q2", prompt: "Go?", options: ["yes"] });
      const [answered, late] = yield* Effect.all([answer("q2"), supersede("q2")], {
        concurrency: "unbounded",
      });
      expect(answered._tag).toBe("accepted");
      expect(late._tag === "refused" && late.reason).toContain('already answered "yes"');
      const q2 = (yield* store.asked("run-a"))[1];
      expect(q2).toMatchObject({ answer: "yes", superseded: null, cause: null, superseder: null });
    }),
  ));

test("a superseded workflow question takes an answer only from the agent the human messaged", () =>
  onStore(
    "collie-store-supersede-d8-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-1", "run-a", { note: "asks" }));
      const question = { run: "run-a", prompt: "What next?", options: ["Implement now"] };
      const asks = (decision: string) => store.asking({ ...question, decision });
      const supersede = (decision: string) =>
        store.supersede({
          run: "run-a",
          decision,
          cause: "delivery-1",
          actor: human,
          agent: "planner",
        });
      const answer = (decision: string, by: ReturnType<typeof agentOn>) =>
        store.settle({
          run: "run-a",
          decision,
          value: "Implement now",
          request: `${by.requestId}-${decision}`,
          answerer: by,
        });

      yield* asks("next-1");
      yield* supersede("next-1");
      const reviewer = yield* answer("next-1", agentOn("run-a", "reviewer"));
      expect(reviewer._tag === "refused" && reviewer.reason).toContain("superseded");
      const elsewhere = yield* answer("next-1", agentOn("run-b", "planner"));
      expect(elsewhere._tag).toBe("refused");
      const planner = yield* answer("next-1", agentOn("run-a", "planner"));
      expect(planner._tag).toBe("accepted");
      expect((yield* store.asked("run-a"))[0]).toMatchObject({
        answer: "Implement now",
        cause: "delivery-1",
        messaged: [{ agent: "planner" }],
      });

      yield* asks("next-2");
      yield* supersede("next-2");
      yield* store.asking({ ...question, decision: "next-2-revision", revises: "next-2" });
      const revised = yield* answer("next-2", agentOn("run-a", "planner"));
      expect(revised._tag === "refused" && revised.reason).toContain("superseded");
      const row = Arr.findFirst(yield* store.asked("run-a"), (one) => one.decision === "next-2");
      expect(row._tag === "Some" && row.value.answer).toBeNull();
    }),
  ));

test("a revision opens only for the agents its caller found finished, not one messaged since", () =>
  onStore(
    "collie-store-revise-stale-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-1", "run-a", { note: "asks" }));
      yield* store.asking({ run: "run-a", decision: "go", prompt: "Go?", options: ["yes"] });
      yield* store.supersede({
        run: "run-a",
        decision: "go",
        cause: "delivery-1",
        actor: human,
        agent: "planner",
      });
      const checked = (yield* store.asked("run-a"))[0]!.messaged ?? [];
      const revise = (name: string, messaged: typeof checked) =>
        store.revise({ run: "run-a", decision: "go", name, messaged });

      yield* store.alsoMessaged({ run: "run-a", decision: "go", agent: "reviewer" });
      expect(yield* revise("go.r2", checked)).toBe(false);

      const refreshed = (yield* store.asked("run-a"))[0]!.messaged ?? [];
      yield* store.alsoMessaged({ run: "run-a", decision: "go", agent: "planner" });
      expect(yield* revise("go.r2", refreshed)).toBe(false);

      expect(yield* revise("go.r2", (yield* store.asked("run-a"))[0]!.messaged ?? [])).toBe(true);
    }),
  ));

test("only questions a human's message can still set aside or extend are supersedable", () =>
  onStore(
    "collie-store-supersedable-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-1", "run-a", { note: "asks" }));
      const question = { run: "run-a", prompt: "Go?", options: ["yes"] };
      const supersede = (decision: string) =>
        store.supersede({ run: "run-a", decision, cause: "d-1", actor: human, agent: "planner" });
      yield* store.asking({ ...question, decision: "open" });
      yield* store.asking({ ...question, decision: "aside" });
      yield* supersede("aside");
      yield* store.asking({ ...question, decision: "own", asker: "build" });
      yield* supersede("own");
      yield* store.asking({ ...question, decision: "old" });
      yield* supersede("old");
      const [old] = Arr.filter(yield* store.asked("run-a"), (one) => one.decision === "old");
      const messaged = old!.messaged ?? [];
      yield* store.revise({ run: "run-a", decision: "old", name: "old.r2", messaged });
      yield* store.settle({ run: "run-a", decision: "old.r2", value: "yes", request: "a-1" });

      expect(Arr.map(yield* store.supersedable(), (one) => one.decision).sort()).toEqual([
        "aside",
        "open",
      ]);
    }),
  ));

test("the questions of several Runs are read together, each Run's in the order they were asked", () =>
  onStore(
    "collie-store-asked-of-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-1", "run-a", { note: "a" }));
      yield* store.admit(admission("req-2", "run-b", { note: "b" }));
      yield* store.admit(admission("req-3", "run-c", { note: "c" }));
      const ask = (run: string, decision: string) =>
        store.asking({ run, decision, prompt: "Go?", options: ["yes"] });
      yield* ask("run-a", "first");
      yield* ask("run-b", "other");
      yield* ask("run-a", "second");
      yield* ask("run-c", "unread");
      yield* store.settle({ run: "run-a", decision: "first", value: "yes", request: "a-1" });

      const asked = yield* store.askedOf(["run-a", "run-b", "run-never"]);
      expect(
        Arr.map([...asked], ([run, rows]) => [run, Arr.map(rows, (one) => one.decision)]),
      ).toEqual([
        ["run-a", ["first", "second"]],
        ["run-b", ["other"]],
      ]);
      expect(asked.get("run-a")).toEqual(yield* store.asked("run-a"));
      expect((yield* store.askedOf([])).size).toBe(0);
    }),
  ));

test("two requests with the same input are two runs", () =>
  onStore(
    "collie-store-separate-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-1", "run-a", { note: "same" }));
      yield* store.admit(admission("req-2", "run-b", { note: "same" }));
      expect(Arr.map(yield* store.runs, (row) => row.run).sort()).toEqual(["run-a", "run-b"]);
    }),
  ));

test("what a host admitted is there when the database is opened again", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-store-reopen-" });
      const file = `${dir}/host.db`;

      yield* Effect.gen(function* () {
        const store = yield* Store;
        yield* store.remember({
          name: "proof@1",
          workflow: "proof",
          entry: "/saved/proof.ts",
          hints: { target: "diff-target" },
        });
        yield* store.admit(admission("req-1", "run-a", { note: "durable" }));
      }).pipe(Effect.provide(opens(file)), Effect.scoped);

      yield* Effect.gen(function* () {
        const store = yield* Store;
        expect(yield* store.generations).toEqual([
          {
            name: "proof@1",
            workflow: "proof",
            entry: "/saved/proof.ts",
            hints: { target: "diff-target" },
          },
        ]);
        const found = yield* store.run("run-a");
        expect(found?.request).toBe("req-1");
        expect(found?.execution).toBe("execution-run-a");
        expect(Arr.map(yield* store.pending, (row) => row.run)).toEqual(["run-a"]);
      }).pipe(Effect.provide(opens(file)), Effect.scoped);
    }).pipe(Effect.scoped),
  ));

test("a run belongs to the task and the run it was started from", () =>
  onStore(
    "collie-store-belongs-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(
        admission("req-1", "run-a", { note: "child" }, { task: "task-7", parent: "run-parent" }),
      );
      const found = yield* store.run("run-a");
      expect(found?.task).toBe("task-7");
      expect(found?.parent).toBe("run-parent");
      yield* store.admit(admission("req-2", "run-b", { note: "alone" }));
      expect((yield* store.run("run-b"))?.task).toBeNull();
    }),
  ));

test("a run the engine has taken is no longer work to recover", () =>
  onStore(
    "collie-store-accepted-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-1", "run-a", { note: "accepted" }));
      expect(yield* store.pending).toHaveLength(1);
      yield* store.accepted("run-a");
      expect(yield* store.pending).toHaveLength(0);
    }),
  ));

test("a subscriber is told once the change is committed", () =>
  onStore(
    "collie-store-changes-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-1", "run-a", { note: "before" }));

      const seen = yield* Effect.forkChild(Stream.runCollect(Stream.take(store.changes, 2)));
      yield* Effect.yieldNow;
      yield* store.admit(admission("req-2", "run-b", { note: "after" }));

      const updates = yield* Fiber.join(seen);
      expect(Arr.map(updates, (rows) => Arr.map(rows, (row) => row.run))).toEqual([
        ["run-a"],
        ["run-a", "run-b"],
      ]);
    }),
  ));

test("Runs read again with nothing written are the rows read before, and a write renews only its Run's", () =>
  onStore(
    "collie-store-kept-rows-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-a", "run-a", { note: "a" }));
      yield* store.admit(admission("req-b", "run-b", { note: "b" }));
      const before = yield* store.runs;
      expect(yield* store.runs).toBe(before);

      yield* store.accepted("run-b");
      const after = yield* store.runs;
      expect(after[0]).toBe(before[0]);
      expect(after[1]).not.toBe(before[1]);
      expect(after[1]?.accepted).not.toBeNull();
    }),
  ));

test("a write reads again only the rows of the Runs it wrote, and an announce none", () =>
  onStore(
    "collie-store-written-rows-",
    Effect.gen(function* () {
      const store = yield* Store;
      const sql = yield* SqlClient.SqlClient;
      yield* store.admit(admission("req-a", "run-a", { note: "a" }));
      yield* store.admit(admission("req-b", "run-b", { note: "b" }));
      const before = yield* store.runs;

      yield* sql`UPDATE collie_runs SET project = '/elsewhere' WHERE run = 'run-a'`;
      yield* store.announce;
      yield* store.accepted("run-b");
      yield* store.admit(admission("req-c", "run-c", { note: "c" }));
      const after = yield* store.runs;

      expect(after[0]).toBe(before[0]);
      expect(after[1]?.accepted).not.toBeNull();
      expect(Arr.map(after, (row) => row.run)).toEqual(["run-a", "run-b", "run-c"]);
    }),
  ));

const waitingRead = Effect.gen(function* () {
  const store = yield* Store;
  const sql = yield* SqlClient.SqlClient;
  yield* store.admit(admission("req-a", "run-a", { note: "a" }));
  yield* store.runs;
  yield* store.accepted("run-a");
  const held = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  yield* sql
    .withTransaction(Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release)))
    .pipe(Effect.forkChild({ startImmediately: true }));
  yield* Deferred.await(held);
  const first = yield* store.runs.pipe(Effect.forkChild({ startImmediately: true }));
  return { store, first, release: Deferred.succeed(release, undefined) };
});

test("a read of the Runs made while another is reading them again has the writes before it", () =>
  onStore(
    "collie-store-overlap-",
    Effect.gen(function* () {
      const { store, first, release } = yield* waitingRead;
      const second = yield* store.runs.pipe(Effect.forkChild({ startImmediately: true }));
      yield* release;
      expect((yield* Fiber.join(second))[0]?.accepted).not.toBeNull();
      expect((yield* Fiber.join(first))[0]?.accepted).not.toBeNull();
    }),
  ));

test("a read of the Runs interrupted while reading them again leaves the writes to the next", () =>
  onStore(
    "collie-store-interrupted-",
    Effect.gen(function* () {
      const { store, first, release } = yield* waitingRead;
      yield* Fiber.interrupt(first);
      yield* release;
      expect((yield* store.runs)[0]?.accepted).not.toBeNull();
    }),
  ));

test("a question asked of one Run moves that Run's decisions alone, and an announce moves none", () =>
  onStore(
    "collie-store-decided-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("req-a", "run-a", {}));
      yield* store.admit(admission("req-b", "run-b", {}));
      const decided = yield* store.decided;
      const a = decided("run-a");
      const b = decided("run-b");

      yield* store.asking({ run: "run-a", decision: "go", prompt: "Go?", options: ["yes"] });
      yield* store.announce;
      expect(decided("run-a")).not.toBe(a);
      expect(decided("run-b")).toBe(b);
    }),
  ));

test("a write to a Run's row moves that Run's revision in the host's Run model, and no other", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-store-model-" });
      yield* Effect.gen(function* () {
        const store = yield* Store;
        const model = yield* RunModel;
        yield* store.admit(admission("req-a", "run-a", {}));
        yield* store.admit(admission("req-b", "run-b", {}));
        const a = model.revision("run-a").seq;
        const b = model.revision("run-b").seq;
        yield* store.recordPlacing("run-a", "{}");
        expect(model.revision("run-a").seq).toBeGreaterThan(a);
        expect(model.revision("run-b").seq).toBe(b);
      }).pipe(
        Effect.provide(
          storeLayer().pipe(
            Layer.provideMerge(runModelLayer(dir, "installation")),
            Layer.provide(
              SqliteClient.layer({ filename: `${dir}/host.db` }).pipe(
                Layer.provideMerge(Reactivity.layer),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped),
  ));

const counted = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let statements = 0;
    let probes = 0;
    const value = yield* read.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          if (isVersionProbe(statement)) {
            probes++;
          } else {
            statements++;
          }
          return statement;
        }),
      ),
    );
    return { value, statements, probes };
  });

test("a held Run's decisions are read from SQLite once until one is asked, answered, superseded or revised; any other Run's every time", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-store-held-asked-" });
      yield* Effect.gen(function* () {
        const store = yield* Store;
        const model = yield* RunModel;
        yield* store.admit(admission("req-a", "run-a", {}));
        yield* store.admit(admission("req-b", "run-b", {}));
        model.hold(new Set(["run-a"]));
        const shown = Effect.map(store.asked("run-a"), (rows) =>
          Arr.map(rows, (row) => [row.decision, row.answer, row.superseded !== null, row.revises]),
        );
        const again = Effect.map(counted(shown), (read) => ({
          statements: read.statements,
          probes: read.probes,
        }));

        expect(yield* shown).toEqual([]);
        expect(yield* again).toEqual({ statements: 0, probes: 1 });
        yield* store.asking({ run: "run-a", decision: "go", prompt: "Go?", options: ["yes"] });
        expect(yield* shown).toEqual([["go", null, false, null]]);
        expect(yield* again).toEqual({ statements: 0, probes: 1 });
        yield* store.asking({ run: "run-a", decision: "stay", prompt: "Stay?", options: ["yes"] });
        expect(yield* shown).toEqual([
          ["go", null, false, null],
          ["stay", null, false, null],
        ]);
        expect(yield* again).toEqual({ statements: 0, probes: 1 });

        yield* store.settle({ run: "run-a", decision: "go", value: "yes", request: "answer-go" });
        expect(yield* shown).toEqual([
          ["go", "yes", false, null],
          ["stay", null, false, null],
        ]);
        expect(yield* again).toEqual({ statements: 0, probes: 1 });

        const superseded = yield* store.supersede({
          run: "run-a",
          decision: "stay",
          cause: "moved on",
          actor: { origin: "cli", requestId: "supersede-stay" },
          agent: "planner",
        });
        expect(yield* shown).toEqual([
          ["go", "yes", false, null],
          ["stay", null, true, null],
        ]);
        expect(yield* again).toEqual({ statements: 0, probes: 1 });

        yield* store.revise({
          run: "run-a",
          decision: "stay",
          name: "stay-2",
          messaged: superseded._tag === "accepted" ? (superseded.row.messaged ?? []) : [],
        });
        expect(Arr.map(yield* shown, ([decision, , , revises]) => [decision, revises])).toEqual([
          ["go", null],
          ["stay", null],
          ["stay-2", "stay"],
        ]);
        expect(yield* again).toEqual({ statements: 0, probes: 1 });

        yield* store.asking({ run: "run-b", decision: "go", prompt: "Go?", options: ["yes"] });
        for (const _ of [1, 2]) {
          expect((yield* counted(store.asked("run-b"))).statements).toBe(1);
        }
        yield* model.disable;
        expect((yield* counted(store.asked("run-a"))).statements).toBe(1);
        expect((yield* counted(store.asked("run-a"))).statements).toBe(1);
      }).pipe(
        Effect.provide(
          storeLayer().pipe(
            Layer.provideMerge(runModelLayer(dir, "installation")),
            Layer.provide(
              SqliteClient.layer({ filename: `${dir}/host.db` }).pipe(
                Layer.provideMerge(Reactivity.layer),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped),
  ));

const ids = (rows: ReadonlyArray<{ readonly run: string }>) => Arr.map(rows, (row) => row.run);

const scanned = <A, E, R>(read: Effect.Effect<A, E, R>) =>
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
    return { value, plan: Arr.map(plans.flat(), (row) => row.detail) };
  });

const withHistory = (count: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`WITH RECURSIVE history(n) AS (
      SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < ${count}
    ) INSERT INTO collie_runs (run, request, workflow, project, input, generation, execution, task, parent, placing, checkout, admitted)
      SELECT 'old-' || n, 'old-' || n, 'proof', '/work', '{}', 'proof@1', 'old-' || n, 'task-' || n, 'old-' || (n + 1),
        '{"requestedBy":{"run":"somebody-else"}}', '{"cwd":"/old","branch":"old-' || n || '","workspace":null,"worktree":null}',
        '2020-01-01' FROM history`,
  );

test("History is paged newest first by admission, and a page's next stays put as Runs are admitted", () =>
  onStore(
    "collie-store-history-",
    Effect.gen(function* () {
      const store = yield* Store;
      const sql = yield* SqlClient.SqlClient;
      for (const [run, at] of [
        ["a", "2026-01-01"],
        ["b", "2026-01-02"],
        ["c", "2026-01-02"],
        ["d", "2026-01-03"],
      ] as const) {
        yield* store.admit(admission(run, run, {}));
        yield* sql`UPDATE collie_runs SET admitted = ${at} WHERE run = ${run}`;
      }

      const first = yield* store.history(null, 2);
      expect(ids(first)).toEqual(["d", "c"]);
      yield* store.admit(admission("e", "e", {}));
      const next = { admitted: first[1]!.admitted, run: first[1]!.run };
      expect(ids(yield* store.history(next, 2))).toEqual(["b", "a"]);
      expect(ids(yield* store.history({ admitted: "2026-01-01", run: "a" }, 2))).toEqual([]);
    }),
  ));

test("the Live Runs are those of every card not archived, a lone Run's card being its own", () =>
  onStore(
    "collie-store-live-",
    Effect.gen(function* () {
      const store = yield* Store;
      const sql = yield* SqlClient.SqlClient;
      yield* store.admit(admission("kept", "kept", {}, { task: "t-live" }));
      yield* store.admit(admission("folded", "folded", {}, { task: "t-old" }));
      yield* store.admit(admission("alone", "alone", {}));
      yield* store.admit(admission("alone-old", "alone-old", {}));
      yield* store.admit(admission("revived", "revived", {}, { task: "t-revived" }));
      yield* sql`
        INSERT INTO collie_archive (task, archived_at) VALUES ('t-old', 1), ('alone-old', 1), ('t-revived', NULL)
        ON CONFLICT (task) DO UPDATE SET archived_at = excluded.archived_at
      `;

      const { value, plan } = yield* scanned(store.live);
      expect(ids(value).sort()).toEqual(["alone", "kept", "revived"]);
      expect(Arr.some(plan, Str.includes("collie_archive_live"))).toBe(true);
    }),
  ));

test("a Run's children, its Task's Runs and the Runs on a branch are read by their own keys", () =>
  onStore(
    "collie-store-keys-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("root", "root", {}, { task: "t1" }));
      yield* store.admit(admission("child", "child", {}, { task: "t2", parent: "root" }));
      yield* store.admit(admission("nested", "nested", {}, { parent: "child" }));
      yield* store.admit(admission("sibling", "sibling", {}, { task: "t1", parent: "root" }));
      yield* store.place("child", {
        checkout: '{"cwd":"/w","branch":"mk/pick","workspace":null,"worktree":null}',
        task: "t2",
      });

      expect(ids(yield* store.children("root")).sort()).toEqual(["child", "sibling"]);
      expect(ids(yield* store.descendants("root")).sort()).toEqual(["child", "nested", "sibling"]);
      expect(ids(yield* store.inTask("t1")).sort()).toEqual(["root", "sibling"]);
      expect(ids(yield* store.ofRuns(["nested", "missing", "root"])).sort()).toEqual([
        "nested",
        "root",
      ]);
      expect(ids(yield* store.onBranch(["mk/pick", "other"]))).toEqual(["child"]);
      expect(yield* store.onBranch([])).toEqual([]);
    }),
  ));

test("a merge request a Run was given or opened names it until the Run is forgotten", () =>
  onStore(
    "collie-store-mrs-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("opener", "opener", {}, { task: "t1" }));
      yield* store.admit(admission("reviewer", "reviewer", {}, { task: "t2" }));
      yield* store.noteMergeRequest("opener", "gitlab.com/g/p!12");
      yield* store.noteMergeRequest("opener", "gitlab.com/g/p!12");
      yield* store.noteMergeRequest("reviewer", "gitlab.com/g/p!12");
      yield* store.noteMergeRequest("reviewer", "gitlab.com/g/p!13");

      expect(ids(yield* store.onMergeRequest("gitlab.com/g/p!12")).sort()).toEqual([
        "opener",
        "reviewer",
      ]);
      yield* store.forget("reviewer");
      expect(ids(yield* store.onMergeRequest("gitlab.com/g/p!12"))).toEqual(["opener"]);
      expect(yield* store.onMergeRequest("gitlab.com/g/p!13")).toEqual([]);
    }),
  ));

test("a Run's related rows are its Task's, their parents and children, the Runs they asked, and those named", () =>
  onStore(
    "collie-store-related-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("parent", "parent", {}, { task: "t0" }));
      yield* store.admit(admission("lead", "lead", {}, { task: "t1", parent: "parent" }));
      yield* store.admit(admission("follow", "follow", {}, { task: "t1" }));
      yield* store.admit(admission("child", "child", {}, { task: "t2", parent: "follow" }));
      yield* store.admit({
        ...admission("asked", "asked", {}, { task: "t3" }),
        placing:
          '{"from":"/work","taskLabel":null,"requestedBy":{"run":"lead","agent":"a","machine":{"installation":"i","name":"here"}}}',
      });
      yield* store.admit(admission("other", "other", {}, { task: "t4" }));
      yield* store.admit(admission("alone", "alone", {}));

      const related = (run: string, also: ReadonlyArray<string> = []) =>
        Effect.map(store.related(run, also), (rows) => ids(rows).sort());
      expect(yield* related("lead")).toEqual(["asked", "child", "follow", "lead", "parent"]);
      expect(yield* related("alone", ["other"])).toEqual(["alone", "other"]);
      expect(yield* store.related("missing", ["lead"])).toEqual([]);
    }),
  ));

test("History is read through indexes, never by scanning every Run", () =>
  onStore(
    "collie-store-indexed-",
    Effect.gen(function* () {
      const store = yield* Store;
      yield* store.admit(admission("lead", "lead", {}, { task: "t1" }));
      yield* withHistory(1000);
      yield* store.noteMergeRequest("old-7", "gitlab.com/g/p!7");
      const { plan } = yield* scanned(
        Effect.all([
          store.inTask("t1"),
          store.children("lead"),
          store.descendants("lead"),
          store.related("lead", ["old-3"]),
          store.history({ admitted: "2026-01-01", run: "x" }, 10),
          store.history(null, 10, { task: "t1" }),
          store.onBranch(["old-5"]),
          store.onMergeRequest("gitlab.com/g/p!7"),
        ]),
      );
      expect(Arr.filter(plan, (detail) => /SCAN (collie_runs|runs|child)\b/.test(detail))).toEqual(
        [],
      );
    }),
  ));

test("an upgrade leaves each older Run's merge requests for the engine to read once", () =>
  onStore(
    "collie-store-mrs-upgrade-",
    Effect.gen(function* () {
      const store = yield* Store;
      const sql = yield* SqlClient.SqlClient;
      yield* store.admit(admission("older", "older", {}));
      yield* sql`DELETE FROM collie_migrations WHERE migration_id >= 34`;
      yield* migrate(undefined);
      yield* store.admit(admission("newer", "newer", {}));

      expect(ids(yield* store.mrsUnread(10))).toEqual(["older"]);
      yield* store.mrsRead("older", ["gitlab.com/g/p!12"]);
      expect(yield* store.mrsUnread(10)).toEqual([]);
      expect(ids(yield* store.onMergeRequest("gitlab.com/g/p!12"))).toEqual(["older"]);
    }),
  ));

test("readTasks batches, deduplicates, ignores missing ids, and chunks above 500 ids", () =>
  onStore(
    "collie-store-read-tasks-",
    Effect.gen(function* () {
      const store = yield* Store;
      const sql = yield* SqlClient.SqlClient;
      expect(yield* store.readTasks([])).toEqual([]);
      const encodeTask = Schema.encodeEffect(Schema.fromJsonString(TaskSchema));
      const total = 510;
      const taskIds: Array<string> = [];
      for (let i = 0; i < total; i++) {
        const id = `task-${Str.padStart(4, "0")(String(i))}`;
        taskIds.push(id);
        const record = yield* encodeTask({
          id,
          workspace: null,
          label: `Label ${i}`,
          cwd: "/tmp/work",
          herd: null,
          created_at: "2026-12-15T12:00:00.000Z",
        });
        yield* sql`INSERT INTO collie_tasks (id, record) VALUES (${id}, ${record})`;
      }
      const found = yield* store.readTasks([...taskIds, taskIds[0]!, "task-missing"]);
      expect(found.length).toBe(total);
      expect(new Set(Arr.map(found, (task) => task.id)).size).toBe(total);
    }),
  ));

test("hot-path SQLite indexes exist after store initialization", () =>
  onStore(
    "collie-store-hot-indexes-",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index'
      `;
      const names = new Set(Arr.map(rows, (row) => row.name));
      expect(names.has("collie_run_facts_name")).toBe(true);
      expect(names.has("collie_narratives_run_ordinal")).toBe(true);
    }),
  ));

test("Store.admit, Store.place, and Store.revive invalidate ARCHIVE reactively and revive cards inside the mutation transaction", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-store-archive-inval-" });
      const reactivity = yield* Reactivity.make;
      const reactivityLayer = Layer.succeed(Reactivity.Reactivity, reactivity);
      const dbLayer = SqliteClient.layer({ filename: `${dir}/host.db` }).pipe(
        Layer.provide(reactivityLayer),
      );
      const layer = Layer.mergeAll(storeLayer(), tasksLayer).pipe(
        Layer.provide(reactivityLayer),
        Layer.provideMerge(dbLayer),
      );

      yield* Effect.gen(function* () {
        const store = yield* Store;
        const tasks = yield* Tasks;
        const sql = yield* SqlClient.SqlClient;

        const makeTask = (id: string) =>
          tasks.put({
            id,
            workspace: null,
            label: id,
            cwd: "/work/thing",
            herd: null,
            created_at: "2026-12-15T12:00:00.000Z",
          });

        yield* makeTask("task-admit");
        yield* makeTask("task-place");
        yield* makeTask("task-revive");

        yield* store.admit(admission("req-admit-0", "r-admit-0", {}, { task: "task-admit" }));
        yield* store.admit(admission("req-place-0", "r-place-0", {}, { task: "task-place" }));
        yield* store.admit(admission("req-revive-0", "r-revive-0", {}, { task: "task-revive" }));

        for (const id of ["task-admit", "task-place", "task-revive"]) {
          yield* sql`
            INSERT INTO collie_archive (task, archived_at, moved)
            VALUES (${id}, 1000, 1)
            ON CONFLICT (task) DO UPDATE SET archived_at = 1000
          `;
        }
        yield* reactivity.invalidate(ARCHIVE);

        expect(yield* tasks.listLive).toEqual([]);
        expect(yield* store.runs).toEqual([]);

        let archiveFlips = 0;
        const offArchive = reactivity.registerUnsafe(ARCHIVE, () => {
          archiveFlips += 1;
        });
        const flipsAtRuns: Array<number> = [];
        const offRuns = reactivity.registerUnsafe(RUNS, () => {
          flipsAtRuns.push(archiveFlips);
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            offArchive();
            offRuns();
          }),
        );

        const flipsBeforeAdmit = archiveFlips;
        yield* store.admit(admission("req-admit-1", "r-admit-1", {}, { task: "task-admit" }));
        expect(archiveFlips).toBeGreaterThan(flipsBeforeAdmit);
        expect(flipsAtRuns.at(-1)).toBeGreaterThan(flipsBeforeAdmit);
        expect(Arr.map(yield* tasks.listLive, (t) => t.id)).toEqual(["task-admit"]);
        expect(Arr.map(yield* store.runs, (r) => r.run)).toEqual(["r-admit-0", "r-admit-1"]);

        yield* store.admit(admission("req-place-1", "r-place-1", {}));
        const flipsBeforePlace = archiveFlips;
        yield* store.place("r-place-1", {
          checkout: '{"cwd":"/work/place"}',
          task: "task-place",
        });
        expect(archiveFlips).toBeGreaterThan(flipsBeforePlace);
        expect(flipsAtRuns.at(-1)).toBeGreaterThan(flipsBeforePlace);
        expect(Arr.map(yield* tasks.listLive, (t) => t.id).sort()).toEqual([
          "task-admit",
          "task-place",
        ]);
        expect(Arr.map(yield* store.runs, (r) => r.run)).toContain("r-place-0");
        expect(Arr.map(yield* store.runs, (r) => r.run)).toContain("r-place-1");

        const flipsBeforeRevive = archiveFlips;
        yield* store.revive(["r-revive-0"]);
        expect(archiveFlips).toBeGreaterThan(flipsBeforeRevive);
        expect(Arr.map(yield* tasks.listLive, (t) => t.id).sort()).toEqual([
          "task-admit",
          "task-place",
          "task-revive",
        ]);
        expect(Arr.map(yield* store.runs, (r) => r.run)).toContain("r-revive-0");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  ));

test("Store.retire purges release claims, task pins, proposal runs, deliveries, and agents while keeping step timing samples", () =>
  onStore(
    "collie-store-retire-tables-",
    Effect.gen(function* () {
      const store = yield* Store;
      const sql = yield* SqlClient.SqlClient;

      yield* store.admit(admission("req-retired", "run-retired", {}, { task: "task-1" }));
      yield* store.accepted("run-retired");
      yield* store.admit(admission("req-kept", "run-kept", {}, { task: "task-2" }));
      yield* store.accepted("run-kept");

      const mrRetired = "gitlab.example.com/mk/app!42";
      const mrKept = "gitlab.example.com/mk/app!43";
      yield* store.claimRelease([
        {
          mr: mrRetired,
          project: "project-1",
          task: "task-1",
          request: "req-retired",
          run_id: "run-retired",
          policy: "manual",
          created_at: "2026-12-16T00:00:00Z",
        },
        {
          mr: mrKept,
          project: "project-1",
          task: "task-2",
          request: "req-kept",
          run_id: "run-kept",
          policy: "manual",
          created_at: "2026-12-16T00:00:00Z",
        },
      ]);
      yield* sql`
        INSERT INTO collie_task_pins (run, task, revision, record)
        VALUES ('run-retired', 'task-1', 1, '{}'), ('run-kept', 'task-2', 1, '{}')
      `;
      yield* sql`
        INSERT INTO collie_proposal_runs (run, proposal)
        VALUES ('run-retired', 'p-1'), ('run-kept', 'p-2')
      `;
      yield* sql`
        INSERT INTO collie_step_times (run, key, workflow, step, at, ms)
        VALUES
          ('run-retired', 's-1', 'release', 'ship', '2026-12-16T00:00:00Z', 100),
          ('run-kept', 's-2', 'release', 'ship', '2026-12-16T00:00:00Z', 100)
      `;
      yield* sql`
        INSERT INTO collie_deliveries (ledger, line)
        VALUES
          ('l-1', '{"id":"d-1","run":"run-retired","state":"sent"}'),
          ('l-1', '{"id":"d-2","run":"run-kept","state":"sent"}')
      `;
      yield* sql`
        INSERT INTO collie_agents (register, agent, record)
        VALUES
          ('reg-1', 'agent-retired', '{"runId":"run-retired","agent":"agent-retired"}'),
          ('reg-1', 'agent-kept', '{"runId":"run-kept","agent":"agent-kept"}')
      `;

      const gone = yield* store.retire(["run-retired"], () => Effect.void);
      expect(gone).toEqual(["run-retired"]);

      expect(yield* store.releaseClaims([mrRetired, mrKept])).toHaveLength(1);
      expect((yield* store.releaseClaims([mrKept]))[0]?.run_id).toBe("run-kept");
      expect(
        yield* sql<{ readonly run: string }>`SELECT run FROM collie_task_pins ORDER BY run`,
      ).toEqual([{ run: "run-kept" }]);
      expect(
        yield* sql<{ readonly run: string }>`SELECT run FROM collie_proposal_runs ORDER BY run`,
      ).toEqual([{ run: "run-kept" }]);
      expect(
        yield* sql<{ readonly run: string }>`SELECT run FROM collie_step_times ORDER BY run`,
      ).toEqual([{ run: "run-kept" }, { run: "run-retired" }]);
      expect(
        yield* sql<{ readonly run: string }>`SELECT run FROM collie_deliveries ORDER BY run`,
      ).toEqual([{ run: "run-kept" }]);
      expect(
        yield* sql<{ readonly agent: string }>`SELECT agent FROM collie_agents ORDER BY agent`,
      ).toEqual([{ agent: "agent-kept" }]);

      const reclaimed = yield* store.claimRelease([
        {
          mr: mrRetired,
          project: "project-1",
          task: "task-1",
          request: "req-next-release",
          run_id: null,
          policy: "manual",
          created_at: "2026-12-16T01:00:00Z",
        },
      ]);
      expect(reclaimed).toEqual([mrRetired]);
    }),
  ));
