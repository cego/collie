import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, flow, Layer, Result, Schema } from "effect";
import { ChildProcessSpawner } from "effect/process";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { buildBoard, taskMrs } from "../src/board";
import { Branches, branchKey } from "../src/branches";
import { readEnv } from "../src/env";
import { recordsLayer } from "../src/records";
import { storeLayer } from "../src/store";
import { orderLaunch, recordLaunch } from "../src/launches";
import type { RunFacts } from "../src/runs";
import { readTaskChanges, taskChangesOf, taskChangesText } from "../src/task-changes";
import { PUSHES, recordPush } from "../src/pushes";
import { writeTask } from "../src/task";
import { epochMs } from "../src/time";
import { runEffect } from "./support/effect";
import { madeRun, wholeReadsOf } from "./support/records";

const API = "https://gitlab.example.com/payments/api/-/merge_requests/42";
const LEDGER = "mr:gitlab.example.com/payments/ledger!42";
const TASK = "task-refunds";

const targeting = (target: string) => ({
  inputs: { target },
  strategies: { target: "diff-target" as const },
  sources: {},
});

const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

const reviewed = (dir: string, run: RunFacts, operation: string, report: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const output = `${dir}/agents/${run.id}/${operation}.json`;
    yield* fs.makeDirectory(`${dir}/agents/${run.id}`, { recursive: true });
    yield* fs.writeFileString(output, report);
    yield* recordLaunch({
      agent: `${run.id}-${operation}`,
      output,
      reused: false,
      runId: run.id,
      operation,
      role: "reviewer",
      workflow: run.workflow,
      harness: "claude",
    });
    yield* orderLaunch({ runId: run.id, operation });
  });

const recorded = (run: RunFacts, head: string, findings: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(`${run.dir}/review.md`, "# Review\n");
    yield* fs.writeFileString(`${run.dir}/findings.json`, asJson(findings));
    yield* fs.writeFileString(`${run.dir}/review-head`, head);
  });

const payments = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-task-changes-" });
  yield* writeTask({
    id: TASK,
    workspace: "w1",
    label: "payments | Handle duplicate refunds",
    cwd: "/payments",
    created_at: "2026-11-30T10:00:00Z",
  });
  const run = (id: string, minute: number, over: Partial<RunFacts>) =>
    madeRun(dir, {
      id,
      task: TASK,
      cwd: "/payments",
      branch: `b-${id}`,
      state: "succeeded",
      created: `2026-11-30T10:0${minute}:00Z`,
      finished: `2026-11-30T10:0${minute}:30Z`,
      ...over,
    });
  const runs = [
    yield* run("r-plan", 1, { workflow: "plan" }),
    yield* run("r-implement", 2, { workflow: "implement", mr: API }),
    yield* run("r-review", 3, {
      workflow: "review",
      settled: targeting("mr:gitlab.example.com/payments/api!42"),
    }),
    yield* run("r-retention", 4, { workflow: "review", settled: targeting(LEDGER) }),
    yield* run("r-plan-review", 5, { workflow: "review", settled: targeting("") }),
    yield* run("r-legacy", 6, { workflow: "review", settled: targeting("mr:42") }),
  ];
  const [, , review, retention, planReview] = runs;
  yield* reviewed(
    dir,
    review!,
    "review-claude",
    asJson({
      verdict: "findings",
      summary: "One refund path is unguarded.",
      findings: [{ severity: "major", title: "Unguarded replay" }],
    }),
  );
  yield* recorded(review!, "a1a1a1a", [{ id: "F1", status: "open", head: "a1a1a1a" }]);
  yield* reviewed(
    dir,
    retention!,
    "review-claude",
    asJson({
      verdict: "findings",
      summary: "Retention is cut short.",
      findings: [
        {
          severity: "major",
          title: "Deleted retention check",
          file: "ledger.ts",
          line: 12,
          end: 13,
          side: "old",
          quote: "keep(30)",
        },
        { severity: "minor", title: "Typo" },
      ],
    }),
  );
  yield* recorded(retention!, "b2b2b2b", []);
  yield* recorded(planReview!, "", [{ id: "P1", status: "fixed" }]);
  return { dir, runs };
});

test("Payments: two MRs of one number stay apart, each with its contributing Runs, and three reports keep their own Runs", () =>
  runEffect(
    Effect.gen(function* () {
      const { runs } = yield* payments;
      const read = yield* taskChangesOf("inst-pc", runs);

      expect(Arr.map(read.changes, (one) => one.id)).toEqual([
        "gitlab.example.com/payments/api!42",
        "gitlab.example.com/payments/ledger!42",
      ]);
      expect(Arr.map(read.changes, (one) => one.label)).toEqual([
        "payments/api!42",
        "payments/ledger!42",
      ]);
      expect(read.changes[0]?.url).toBe(API);
      expect(
        Arr.map(read.changes[0]?.runs ?? [], (one) => [one.run, one.relation, one.said]),
      ).toEqual([
        ["r-review", "targeted", "mr:gitlab.example.com/payments/api!42"],
        ["r-implement", "opened", API],
      ]);
      expect(Arr.map(read.changes[1]?.runs ?? [], (one) => one.run)).toEqual(["r-retention"]);
      for (const one of Arr.flatMap(read.changes, (change) => change.runs)) {
        expect(one.installation).toBe("inst-pc");
      }

      expect(
        Arr.map(read.reviews, (one) => [one.run, one.source, one.change, one.revision]),
      ).toEqual([
        ["r-plan-review", "review", null, null],
        ["r-retention", "review-claude", "gitlab.example.com/payments/ledger!42", "b2b2b2b"],
        ["r-review", "review-claude", "gitlab.example.com/payments/api!42", "a1a1a1a"],
      ]);
      expect(Arr.map(read.reviews, (one) => [one.findings, one.open, one.synthesis])).toEqual([
        [1, 0, false],
        [2, 2, false],
        [1, 1, false],
      ]);
      expect(Arr.map(read.reviews, (one) => one.reviewed)).toEqual([
        null,
        LEDGER,
        "mr:gitlab.example.com/payments/api!42",
      ]);
      expect(read.reviews[1]?.located).toEqual([
        {
          severity: "major",
          title: "Deleted retention check",
          file: "ledger.ts",
          line: 12,
          detail: null,
          end: 13,
          side: "old",
          quote: "keep(30)",
          head: "b2b2b2b",
        },
      ]);
      expect(
        Arr.map(read.reviews, (one) => one.located.length),
        "a finding opens from the Overview only with a file, a line, a head and a merge request",
      ).toEqual([0, 1, 0]);

      expect(read.unresolved).toEqual([
        {
          installation: "inst-pc",
          run: "r-legacy",
          workflow: "review",
          relation: "targeted",
          said: "mr:42",
        },
      ]);
    }),
  ));

test("the board's card counts the same merge requests the Task's index lists", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, runs } = yield* payments;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.die(new Error("drawing a card must not start a command")),
      );
      const views = yield* buildBoard({
        env: readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/payments" }),
        runs,
        registered: [],
        now: epochMs("2026-11-30T11:00:00Z"),
        offers: () => Effect.succeed([]),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const card = Arr.findFirst(views, (view) => view.id === TASK);
      const read = yield* taskChangesOf("inst-pc", runs);
      expect(
        Arr.map(card._tag === "Some" ? (card.value.mrs ?? []) : [], (one) => one.id).sort(),
      ).toEqual(Arr.map(read.changes, (one) => one.id).sort());
    }),
  ));

test("a legacy bare number resolves only once its checkout's project is known, and then joins that change", () =>
  runEffect(
    Effect.gen(function* () {
      const { runs } = yield* payments;
      const legacy = runs.at(-1)!;
      yield* Branches.use((branches) =>
        branches.put(
          new Map([
            [
              branchKey(legacy.cwd, legacy.branch),
              { head: null, project: "gitlab.example.com/payments/api", movement: null },
            ],
          ]),
        ),
      );
      const read = yield* taskChangesOf("inst-pc", runs);
      expect(read.unresolved).toEqual([]);
      expect(Arr.map(read.changes[0]?.runs ?? [], (one) => [one.run, one.said])).toContainEqual([
        "r-legacy",
        "mr:42",
      ]);
    }),
  ));

test("a Run that targets one merge request and opens another relates to both, on the index and on the card", () =>
  runEffect(
    Effect.gen(function* () {
      const { dir, runs } = yield* payments;
      const facts = {
        task: TASK,
        cwd: "/payments",
        workflow: "implement",
        mr: API,
      };
      const both = yield* madeRun(dir, {
        ...facts,
        id: "r-both",
        branch: "b-r-both",
        created: "2026-11-30T10:03:45Z",
        settled: targeting(LEDGER),
      });
      const same = yield* madeRun(dir, {
        ...facts,
        id: "r-same",
        branch: "b-r-same",
        created: "2026-11-30T10:08:00Z",
        settled: targeting("mr:gitlab.example.com/payments/api!42"),
      });
      const other = yield* madeRun(dir, {
        ...facts,
        id: "r-other",
        branch: "b-r-other",
        created: "2026-11-30T10:09:00Z",
        settled: targeting("mr:gitlab.example.com/payments/ledger!43"),
      });
      yield* reviewed(dir, both, "review-claude", asJson({ verdict: "clean", findings: [] }));
      const all = [...runs, both, same, other];
      const read = yield* taskChangesOf("inst-pc", all);
      const related = (run: string) =>
        Arr.flatMap(read.changes, (change) =>
          Arr.flatMap(change.runs, (one) =>
            one.run === run ? [[change.id, one.relation, one.said]] : [],
          ),
        );
      expect(related("r-both")).toEqual([
        ["gitlab.example.com/payments/api!42", "opened", API],
        ["gitlab.example.com/payments/ledger!42", "targeted", LEDGER],
      ]);
      expect(related("r-other")).toEqual([
        ["gitlab.example.com/payments/api!42", "opened", API],
        [
          "gitlab.example.com/payments/ledger!43",
          "targeted",
          "mr:gitlab.example.com/payments/ledger!43",
        ],
      ]);
      expect(related("r-same")).toEqual([["gitlab.example.com/payments/api!42", "opened", API]]);
      expect(
        Arr.map(
          Arr.filter(read.reviews, (one) => one.run === "r-both"),
          (one) => one.change,
        ),
      ).toEqual(["gitlab.example.com/payments/ledger!42"]);
      const ledger = Arr.findFirst(
        (yield* taskMrs(all)).entries,
        (one) => one.id === "gitlab.example.com/payments/ledger!42",
      );
      expect(ledger._tag === "Some" ? ledger.value.owner : null).toBe("r-retention");

      const spawner = ChildProcessSpawner.make(() =>
        Effect.die(new Error("drawing a card must not start a command")),
      );
      const views = yield* buildBoard({
        env: readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/payments" }),
        runs: all,
        registered: [],
        now: epochMs("2026-11-30T11:00:00Z"),
        offers: () => Effect.succeed([]),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const card = Arr.findFirst(views, (view) => view.id === TASK);
      expect(
        Arr.map(card._tag === "Some" ? (card.value.mrs ?? []) : [], (one) => one.id).sort(),
      ).toEqual(Arr.map(read.changes, (one) => one.id).sort());
    }),
  ));

test("each reviewer's report is indexed beside the synthesis, and only the latest carries the recorded head", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-task-reviews-" });
      const run = yield* madeRun(dir, {
        id: "r-panel",
        task: TASK,
        workflow: "review",
        settled: targeting(LEDGER),
      });
      yield* reviewed(
        dir,
        run,
        "review-claude",
        asJson({
          verdict: "findings",
          findings: [{ severity: "major", title: "A" }],
        }),
      );
      yield* reviewed(dir, run, "review-codex", asJson({ verdict: "clean", findings: [] }));
      yield* reviewed(dir, run, "review-gemini", "{not a report");
      yield* reviewed(
        dir,
        run,
        "synthesize",
        asJson({
          verdict: "findings",
          summary: "One finding stands.",
          findings: [{ severity: "major", title: "A" }],
        }),
      );
      yield* recorded(run, "c3c3c3c", []);
      const read = yield* taskChangesOf("inst-pc", [run]);
      expect(
        Arr.map(read.reviews, (one) => [one.source, one.synthesis, one.verdict, one.revision]),
      ).toEqual([
        ["review-claude", false, "findings", null],
        ["review-codex", false, "clean", null],
        ["review-gemini", false, null, null],
        ["synthesize", true, "findings", "c3c3c3c"],
      ]);
      expect(read.reviews[2]?.unavailable).not.toBeNull();
    }),
  ));

test("the Collie tool's text reports the Run's action from the ledger when present", () => {
  const row = { installation: "inst-pc", workflow: "implement", said: API };
  const text = taskChangesText(TASK, {
    task: TASK,
    changes: [
      {
        id: "gitlab.example.com/payments/api!42",
        label: "payments/api!42",
        url: API,
        runs: [
          { ...row, run: "r-old", relation: "targeted", did: "not-recorded" },
          { ...row, run: "r-none", relation: "opened", did: "none" },
          { ...row, run: "r-legacy", relation: "targeted" },
          {
            ...row,
            run: "r-again",
            relation: "opened",
            did: "pushed",
            heads: [
              { head: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", at: "2026-12-09T10:00:00Z" },
            ],
          },
        ],
        pushers: [
          {
            installation: "inst-pc",
            run: "r-direct",
            workflow: "implement",
            did: "opened",
            heads: [
              { head: "1234567d4e5f60718293a4b5c6d7e8f901234567", at: "2026-12-09T09:00:00Z" },
            ],
          },
          {
            installation: "inst-pc",
            run: "r-push",
            workflow: "implement",
            did: "pushed",
            heads: [
              { head: "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567", at: "2026-12-09T11:00:00Z" },
            ],
          },
        ],
      },
    ],
    unresolved: [],
    reviews: [],
    unreadable: null,
  });
  expect(text).toContain(`implement r-again pushed it (${API}): 9f8e7d6`);
  expect(text).not.toContain("r-again opened");
  expect(text).toContain("implement r-direct opened it: 1234567");
  expect(text).toContain("implement r-push pushed it: 0a1b2c3");
  expect(text).toContain(`implement r-none (${API}); no change`);
  expect(text).toContain(`implement r-old (${API}); pushes not recorded`);
  expect(text).toContain(`implement r-legacy targeted it (${API})`);
});

test("a Run whose own publish opened a merge request it holds no record of reads opened, beside it as a pusher", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-task-opener-" });
      const run = yield* madeRun(dir, { id: "r-direct", task: TASK, workflow: "implement" });
      const line = {
        at: "2026-12-09T10:00:00Z",
        branch: "b-r-direct",
        head: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432",
        mr: "gitlab.example.com/payments/api!42",
        url: API,
        opened: true,
      };
      const read = yield* taskChangesOf("inst-pc", [run], {
        pushed: new Map([["r-direct", new Set([line.mr])]]),
        pushes: new Map([["r-direct", [line]]]),
        began: null,
      });
      expect(Arr.map(read.changes, (one) => [one.id, one.runs, one.pushers])).toEqual([
        [
          "gitlab.example.com/payments/api!42",
          [],
          [
            {
              installation: "inst-pc",
              run: "r-direct",
              workflow: "implement",
              did: "opened",
              heads: [{ head: line.head, at: line.at }],
            },
          ],
        ],
      ]);
    }),
  ));

// WARNING: the push journal's start is read from host.db's migrations, so the read needs SQL beside the records.
const recordsWithSql = recordsLayer.pipe(
  Layer.provideMerge(storeLayer()),
  Layer.provideMerge(Layer.orDie(SqliteClient.layer({ filename: ":memory:" }))),
  Layer.provide(Reactivity.layer),
);

// WARNING: counts only the statements that read the push journal or the merge-request index, so other reads may change freely.
const pushReads = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let reads = 0;
    let indexReads = 0;
    const value = yield* read.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          const [text, params] = statement.compile();
          if (Str.includes("collie_run_lines")(text) && params.includes(PUSHES)) {
            reads++;
          }
          if (Str.includes("collie_run_mrs")(text)) {
            indexReads++;
          }
          return statement;
        }),
      ),
    );
    return { value, reads, indexReads };
  });

const threePushers = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-task-push-batch-" });
  yield* writeTask({
    id: TASK,
    workspace: "w1",
    label: "payments | Handle duplicate refunds",
    cwd: "/payments",
    created_at: "2026-11-30T10:00:00Z",
  });
  const runs = yield* Effect.forEach(["r-a", "r-b", "r-c"], (id) =>
    madeRun(dir, { id, task: TASK, workflow: "implement" }),
  );
  yield* Effect.forEach(runs, (run, at) =>
    recordPush(run.dir, {
      at: `2026-12-09T10:0${at}:00Z`,
      branch: `b-${run.id}`,
      head: Str.repeat(40)(`${at}`),
      mr: "gitlab.example.com/payments/api!42",
      url: API,
      opened: false,
    }),
  );
  return runs;
});

test("a Task's changes read every Run's pushes in one statement, and who pushed in one more, however many Runs it has", () =>
  runEffect(
    Effect.gen(function* () {
      const runs = yield* threePushers;
      const { value, reads, indexReads } = yield* pushReads(
        readTaskChanges({ installation: "inst-pc", runs: Effect.succeed(runs), task: TASK }),
      );
      expect(reads).toBe(1);
      expect(indexReads).toBe(1);
      expect(Arr.map(value?.changes[0]?.pushers ?? [], (one) => one.run)).toEqual([
        "r-a",
        "r-b",
        "r-c",
      ]);
    }).pipe(Effect.provide(recordsWithSql)),
  ));

test("a Run that pushed to no merge request is read for its latest push alone, never its whole journal", () =>
  runEffect(
    Effect.gen(function* () {
      const pushers = yield* threePushers;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-task-push-none-" });
      const quiet = yield* madeRun(dir, { id: "r-d", task: TASK, workflow: "implement" });
      yield* Effect.forEach(["1", "2"], (head) =>
        recordPush(quiet.dir, {
          at: "2026-12-09T11:00:00Z",
          branch: "b-r-d",
          head: Str.repeat(40)(head),
          mr: null,
          url: null,
          opened: false,
        }),
      );
      const { value, whole } = yield* wholeReadsOf(
        PUSHES,
        readTaskChanges({
          installation: "inst-pc",
          runs: Effect.succeed([...pushers, quiet]),
          task: TASK,
        }),
      );
      expect(whole).toEqual(["r-a", "r-b", "r-c"]);
      expect(Arr.map(value?.changes[0]?.pushers ?? [], (one) => one.heads.length)).toEqual([
        1, 1, 1,
      ]);
    }).pipe(Effect.provide(recordsWithSql)),
  ));

test("a Run is a pusher only where the merge-request index records its push, whatever its journal holds", () =>
  runEffect(
    Effect.gen(function* () {
      const runs = yield* threePushers;
      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql<{ readonly run: string; readonly mr: string }>`
          SELECT run, mr FROM collie_run_mrs WHERE source = 'push' ORDER BY run
        `,
      ).toEqual([
        { run: "r-a", mr: "gitlab.example.com/payments/api!42" },
        { run: "r-b", mr: "gitlab.example.com/payments/api!42" },
        { run: "r-c", mr: "gitlab.example.com/payments/api!42" },
      ]);
      yield* sql`DELETE FROM collie_run_mrs WHERE run = 'r-b' AND source = 'push'`;
      const read = yield* readTaskChanges({
        installation: "inst-pc",
        runs: Effect.succeed(runs),
        task: TASK,
      });
      expect(Arr.map(read?.changes[0]?.pushers ?? [], (one) => one.run)).toEqual(["r-a", "r-c"]);
    }).pipe(Effect.provide(recordsWithSql)),
  ));
