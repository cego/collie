import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import { conflictFacts } from "../src/park-recheck";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Schema } from "effect";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { materializeFindings, OPEN_FINDINGS } from "../src/finding-status";
import {
  readAhead,
  parentOf,
  linePrefixOf,
  RunRecords,
  VERIFICATIONS_JOURNAL,
  runRecordsLayer,
  stepSamplesOf,
} from "../src/run-records";
import type { RunRecordsApi } from "../src/run-records";
import { makeRunModel } from "../src/run-model";
import type { RunModelApi } from "../src/run-model";
import {
  HeldRecords,
  StoreWrites,
  dataVersion,
  journalTopic,
  withHeldBatch,
} from "../src/store-writes";
import { readBriefsByRun, readRunJournalWhole, runJournal } from "../src/journal";
import { fastForward, runEffect } from "./support/effect";
import { isVersionProbe, recordsAt, runFacts } from "./support/records";
import { recordsReadLayer } from "../src/records";
import { Registered } from "../src/registry";
import type { RegisteredApi } from "../src/registry";
import { LAST_KNOWN_MIGRATION_ID, rollbackAt } from "../src/records-import";
import { Store } from "../src/store";
import { listLiveTasks, writeTask } from "../src/task";
import { listProjects, writeProject } from "../src/project";
import { CardRows } from "../src/card-rows";
import { encodeStepLine, STEPS_FILE } from "../src/steps";

let stateDir: string;
beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectory({
        prefix: "hw-run-records-",
      });
    }),
  ),
);
afterEach(() =>
  runEffect(
    Effect.gen(function* () {
      yield* (yield* FileSystem.FileSystem).remove(stateDir, { recursive: true, force: true });
    }),
  ),
);

const legacy = Effect.fn("test.legacy")(function* (files: Record<string, string>) {
  const fs = yield* FileSystem.FileSystem;
  for (const [name, text] of Rec.toEntries(files)) {
    const file = `${stateDir}/${name}`;
    yield* fs.makeDirectory(parentOf(file), { recursive: true });
    yield* fs.writeFileString(file, text);
  }
});

const records = <A, E>(effect: Effect.Effect<A, E, RunRecords>) =>
  Effect.provide(effect, recordsAt(stateDir));

test("migrate up: the first host imports every legacy record once, as written, and leaves the files", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* legacy({
        "runs/run-a/steps.jsonl": '{"kind":"enter","n":1}\n{"kind":"leave","n":2}\n{"kind":"le',
        "runs/run-a/steering/cards.jsonl": '{"n":1}\nnot json\n{"n":3}\n',
        "runs/run-a/steering/carded": "first\nsecond\nthi",
        "runs/run-a/intent.json": '{"version":2}\n',
        "runs/run-a/merge-request": "https://example.com/o/r/-/merge_requests/7",
        "runs/run-a/steering/progress/01-a.json": '{"ticket":"01"}',
        "runs/run-a/steering/externals.run-a-implementer": "2",
        "runs/run-b/steps.jsonl": '{"kind":"enter","n":9}\n',
        "evidence/run-a/metrics.jsonl": '{"m":1}\n',
        "evidence/run-a/steering/verifications.jsonl": '{"v":1}\n',
        "evidence/run-a/approved.json": "[]",
      });

      const read = records(
        Effect.gen(function* () {
          const one = yield* RunRecords;
          return {
            steps: yield* one.lines("run-a", "steps.jsonl"),
            cards: yield* one.lines("run-a", "steering/cards.jsonl"),
            carded: yield* one.lines("run-a", "steering/carded"),
            other: yield* one.lines("run-b", "steps.jsonl"),
            metrics: yield* one.lines("run-a", "evidence/metrics.jsonl"),
            verifications: yield* one.lines("run-a", "evidence/steering/verifications.jsonl"),
            intent: yield* one.fact("run-a", "intent.json"),
            mr: yield* one.fact("run-a", "merge-request"),
            approved: yield* one.fact("run-a", "evidence/approved.json"),
            steering: yield* one.factsUnder("run-a", "steering/"),
            missing: yield* one.fact("run-a", "landing.json"),
          };
        }),
      );
      const first = yield* read;
      expect(first).toEqual({
        steps: ['{"kind":"enter","n":1}', '{"kind":"leave","n":2}'],
        cards: ['{"n":1}', "not json", '{"n":3}'],
        carded: ["first", "second"],
        other: ['{"kind":"enter","n":9}'],
        metrics: ['{"m":1}'],
        verifications: ['{"v":1}'],
        intent: '{"version":2}\n',
        mr: "https://example.com/o/r/-/merge_requests/7",
        approved: "[]",
        steering: [
          { name: "steering/externals.run-a-implementer", data: "2" },
          { name: "steering/progress/01-a.json", data: '{"ticket":"01"}' },
        ],
        missing: null,
      });
      // WARNING: a file written after the import is not a record, and a second host imports nothing again.
      yield* fs.writeFileString(`${stateDir}/runs/run-a/steps.jsonl`, '{"kind":"late"}\n');
      expect(yield* read).toEqual(first);
      expect(yield* fs.readFileString(`${stateDir}/runs/run-a/intent.json`)).toBe(
        '{"version":2}\n',
      );
    }),
  ));

test("a legacy record the first host cannot read fails the migration, and the next host imports it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* legacy({ "runs/run-a/intent.json": '{"version":1}' });
      yield* fs.chmod(`${stateDir}/runs/run-a/intent.json`, 0o000);
      const read = records(RunRecords.use((one) => one.fact("run-a", "intent.json")));
      expect((yield* Effect.exit(read))._tag).toBe("Failure");
      yield* fs.chmod(`${stateDir}/runs/run-a/intent.json`, 0o644);
      expect(yield* read).toBe('{"version":1}');
    }),
  ));

test("a journal's lines are read back in the order they were appended, apart from other Runs' and journals'", () =>
  runEffect(
    Effect.gen(function* () {
      const one = yield* RunRecords;
      yield* one.append("run-a", "steps.jsonl", ["1", "2"]);
      yield* one.append("run-b", "steps.jsonl", ["b"]);
      yield* one.append("run-a", "steering/cards.jsonl", ["card"]);
      yield* one.append("run-a", "steps.jsonl", ["3"]);
      expect(yield* one.lines("run-a", "steps.jsonl")).toEqual(["1", "2", "3"]);
      expect(yield* one.linesOf(["run-a", "run-b", "run-c"], "steps.jsonl")).toEqual(
        new Map([
          ["run-a", ["1", "2", "3"]],
          ["run-b", ["b"]],
        ]),
      );
    }),
  ));

test("an update reads and writes a fact with no other write between, and null removes it", () =>
  runEffect(
    Effect.gen(function* () {
      const one = yield* RunRecords;
      const bump = one.update("run-a", "count", (was) =>
        Effect.succeed(String(Number(was ?? "0") + 1)),
      );
      yield* Effect.all([bump, bump, bump, bump], { concurrency: "unbounded" });
      expect(yield* one.fact("run-a", "count")).toBe("4");
      yield* one.update("run-a", "count", () => Effect.succeed(null));
      expect(yield* one.fact("run-a", "count")).toBeNull();
      const refused = yield* Effect.exit(
        one.update("run-a", "other", () =>
          one.put("run-a", "other", "half").pipe(Effect.andThen(Effect.fail("no"))),
        ),
      );
      expect(refused._tag).toBe("Failure");
      expect(yield* one.fact("run-a", "other")).toBeNull();
    }),
  ));

test("work moves a Run's activity and bookkeeping does not", () =>
  runEffect(
    Effect.gen(function* () {
      const one = yield* RunRecords;
      yield* one.append("run-a", "steering/seen.jsonl", ["seen"]);
      yield* one.append("run-a", "steering/disposition.jsonl", ["merged"]);
      yield* one.append("run-a", "operations.jsonl", ["asked"]);
      expect(yield* one.activity(["run-a"])).toEqual(new Map());
      yield* one.put("run-b", "intent.json", "{}");
      yield* one.append("run-c", "steps.jsonl", ["entered"]);
      expect([...(yield* one.activity(["run-a", "run-b", "run-c"])).keys()]).toEqual([
        "run-b",
        "run-c",
      ]);
    }),
  ));

test("the first host imports the usual Step times an older build kept past its retired Runs", () =>
  runEffect(
    Effect.gen(function* () {
      const sample = (run: string, step: string, at: string, ms: number) => ({
        workflow: "implement",
        step,
        run,
        key: step,
        at,
        ms,
      });
      yield* legacy({
        "step-durations.json": yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))([
          sample("gone-1", "build", "2026-10-01T10:00:00.000Z", 60_000),
          sample("gone-2", "build", "2026-10-02T10:00:00.000Z", 120_000),
          sample("gone-3", "review", "2026-10-03T10:00:00.000Z", 180_000),
        ]),
      });
      const samples = yield* records(RunRecords.use((one) => one.stepSamples));
      expect(Arr.sortWith(samples, (one) => one.ms, Order.Number)).toEqual([
        { workflow: "implement", step: "build", ms: 60_000 },
        { workflow: "implement", step: "build", ms: 120_000 },
        { workflow: "implement", step: "review", ms: 180_000 },
      ]);
    }),
  ));

test("the host keeps Step times from newly appended steps alongside imported Step times", () =>
  runEffect(
    Effect.gen(function* () {
      const samples = Schema.fromJsonString(
        Schema.Array(
          Schema.Struct({
            workflow: Schema.String,
            step: Schema.String,
            run: Schema.String,
            key: Schema.String,
            at: Schema.String,
            ms: Schema.Finite,
          }),
        ),
      );
      const gone = {
        workflow: "implement",
        step: "build",
        run: "gone",
        key: "build",
        at: "2026-10-01T10:00:00.000Z",
        ms: 60_000,
      };
      yield* legacy({ "step-durations.json": yield* Schema.encodeEffect(samples)([gone]) });
      const kept = yield* Effect.provide(
        Effect.gen(function* () {
          yield* (yield* Store).admit({
            request: "since",
            run: "since",
            workflow: "implement",
            project: "/work",
            input: {},
            provenance: {},
            options: {},
            generation: "implement@1",
            execution: "execution-since",
            task: null,
            parent: null,
          });
          yield* (yield* RunRecords).append(
            "since",
            STEPS_FILE,
            Arr.map(
              [
                {
                  kind: "enter" as const,
                  key: "build",
                  step: {
                    id: "build",
                    title: "",
                    description: "",
                    kind: "agent" as const,
                    role: null,
                    produces: null,
                  },
                  place: null,
                  at: "2026-11-01T10:00:00.000Z",
                },
                { kind: "leave" as const, key: "build", at: "2026-11-01T10:02:00.000Z" },
              ],
              encodeStepLine,
            ),
          );
          return yield* (yield* RunRecords).stepSamples;
        }),
        recordsAt(stateDir),
      );
      expect(Arr.sortWith(kept, (one) => one.ms, Order.Number)).toEqual([
        { workflow: "implement", step: "build", ms: 60_000 },
        { workflow: "implement", step: "build", ms: 120_000 },
      ]);
    }),
  ));

test("the first host imports when each Run last did work, less what was written about it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* legacy({
        "runs/run-a/log.txt": "work\n",
        "agents/run-a/implement.json": "{}",
        "runs/run-a/steering/seen.jsonl": "{}\n",
        "runs/run-a/operations.jsonl": "{}\n",
      });
      const at = (name: string, ms: number) =>
        fs.utimes(`${stateDir}/${name}`, ms / 1000, ms / 1000);
      yield* at("runs/run-a/log.txt", 1_000_000);
      yield* at("agents/run-a/implement.json", 2_000_000);
      yield* at("runs/run-a/steering/seen.jsonl", 9_000_000);
      yield* at("runs/run-a/operations.jsonl", 9_000_000);
      expect(yield* records(RunRecords.use((one) => one.activity(["run-a"])))).toEqual(
        new Map([["run-a", 2_000_000]]),
      );
    }),
  ));

test("a write names its Run to the Run model once it is committed", () =>
  runEffect(
    Effect.gen(function* () {
      const moved: Array<string> = [];
      yield* Effect.gen(function* () {
        const one = yield* RunRecords;
        yield* one.append("run-a", "steps.jsonl", ["1"]);
        yield* one.put("run-b", "intent.json", "{}");
        yield* one.update("run-c", "landing.json", () => Effect.succeed("{}"));
      }).pipe(
        Effect.provide(recordsAt(stateDir)),
        Effect.provideService(StoreWrites, (runs) => moved.push(...runs)),
      );
      expect(moved).toEqual(["run-a", "run-b", "run-c"]);
    }),
  ));

test("a read-only connection reads what the host committed", () =>
  runEffect(
    Effect.gen(function* () {
      yield* records(RunRecords.use((one) => one.append("run-a", "steps.jsonl", ["1"])));
      const lines = yield* RunRecords.use((one) => one.lines("run-a", "steps.jsonl")).pipe(
        Effect.provide(
          runRecordsLayer.pipe(
            Layer.provide(
              Layer.orDie(SqliteClient.layer({ filename: `${stateDir}/host.db`, readonly: true })),
            ),
            Layer.provide(Reactivity.layer),
          ),
        ),
      );
      expect(lines).toEqual(["1"]);
    }),
  ));

test("migration 46 rebuilds collie_run_lines as ROWID, splits cold blobs and verification tails, and keeps exact read parity", () =>
  runEffect(
    Effect.gen(function* () {
      yield* legacy({
        "runs/run-a/steps.jsonl": '{"kind":"enter","key":"k1"}\n',
        "runs/run-a/steering/cards.jsonl": '{"kind":"final","id":"c1","body":"huge-card-body"}\n',
        "runs/run-a/operations.jsonl": '{"operation":"start","detail":"audit-blob"}\n',
        "runs/run-a/reviews.jsonl": '{"verdict":"clean","body":"huge-review"}\n',
        "evidence/run-a/steering/verifications.jsonl":
          '{"name":"unit","result":"pass","at":"2026-10-01T00:00:00Z","tail":"passing stdout"}\n{"name":"lint","result":"fail","at":"2026-10-01T00:01:00Z","tail":"failing stderr"}\n',
      });
      const built = yield* Layer.build(recordsAt(stateDir));
      const one = Context.get(built, RunRecords);
      const sql = Context.get(built, SqlClient.SqlClient);

      const ddl = yield* sql<{ readonly name: string; readonly sql: string }>`
        SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('collie_run_lines', 'collie_run_blobs')
      `;
      const linesDdl = Arr.findFirst(ddl, (r) => r.name === "collie_run_lines");
      expect(linesDdl._tag).toBe("Some");
      if (linesDdl._tag === "Some") {
        expect(linesDdl.value.sql).not.toContain("WITHOUT ROWID");
        expect(linesDdl.value.sql).not.toContain("brief");
      }

      const blobCount = yield* sql<{
        readonly n: number;
      }>`SELECT count(*) AS n FROM collie_run_blobs`;
      expect(blobCount[0]?.n).toBe(5);
      const blobTypes = yield* sql<{
        readonly kind: string;
      }>`SELECT DISTINCT typeof(body) AS kind FROM collie_run_blobs`;
      expect(blobTypes).toEqual([{ kind: "blob" }]);

      const rawCardLine = yield* sql<{ readonly line: string; readonly kind: string | null }>`
        SELECT line, kind FROM collie_run_lines WHERE run = 'run-a' AND journal = 'steering/cards.jsonl'
      `;
      expect(rawCardLine).toEqual([{ line: "", kind: "final" }]);

      expect(yield* one.lines("run-a", "steering/cards.jsonl")).toEqual([
        '{"kind":"final","id":"c1","body":"huge-card-body"}',
      ]);
      expect(yield* one.lines("run-a", "operations.jsonl")).toEqual([
        '{"operation":"start","detail":"audit-blob"}',
      ]);
      expect(yield* one.lines("run-a", "reviews.jsonl")).toEqual([
        '{"verdict":"clean","body":"huge-review"}',
      ]);

      const verLines = yield* one.lines("run-a", "evidence/steering/verifications.jsonl");
      expect(verLines).toHaveLength(2);
      expect(verLines[0]).toContain("passing stdout");
      expect(verLines[1]).toContain("failing stderr");

      const briefs = (yield* one.briefsOf(["run-a"], "evidence/steering/verifications.jsonl")).get(
        "run-a",
      );
      expect(briefs).toHaveLength(2);
      expect(briefs![0]).not.toContain("passing stdout");
      expect(briefs![1]).toContain("failing stderr");

      yield* one.append("run-a", "steering/cards.jsonl", [
        '{"kind":"round","id":"c2","body":"second"}',
      ]);
      yield* one.append("run-a", "evidence/steering/verifications.jsonl", [
        '{"name":"typecheck","result":"pass","at":"2026-10-01T00:02:00Z","tail":"tsc ok"}',
      ]);
      expect(yield* one.lines("run-a", "steering/cards.jsonl")).toEqual([
        '{"kind":"final","id":"c1","body":"huge-card-body"}',
        '{"kind":"round","id":"c2","body":"second"}',
      ]);
      const lastCard = (yield* one.lastOf(["run-a"], "steering/cards.jsonl", ["final"])).get(
        "run-a",
      );
      expect(lastCard).toEqual(['{"kind":"final","id":"c1","body":"huge-card-body"}']);
    }).pipe(Effect.scoped),
  ));

test("a Run's controls are imported once from the state directory's files", () =>
  runEffect(
    Effect.gen(function* () {
      yield* legacy({
        "stop.run-a": "",
        "hold.run-a": "Paused before Build",
        "parked.run-a": "no usage left",
        "parked.run-a.new": "torn",
        "notified.run-a": "done:x\nfailed:y\n",
        "awaited.run-a/run-a.1": "",
        "relaunch/run-a/build.json": '{"agent":"build"}',
        "running-checks/c1.json": '{"id":"c1","run":"run-a"}',
        "finished-checks/c2.json": '{"id":"c2","run":"run-a"}',
      });
      const imported = yield* records(
        Effect.gen(function* () {
          const one = yield* RunRecords;
          const read = {
            stop: yield* one.control("stop", "run-a"),
            hold: yield* one.control("hold", "run-a"),
            parked: yield* one.control("parked", "run-a"),
            notified: yield* one.controlsOf("notified", "run-a"),
            awaited: yield* one.controlsOf("awaited", "run-a"),
            relaunch: yield* one.control("relaunch", "run-a", "build"),
            checks: yield* one.everyControl("running-check"),
            finished: yield* one.everyControl("finished-check"),
          };
          yield* one.setControl("hold", "run-a", null);
          yield* one.setControl("usage", "run-b", '{"until":"later"}');
          return read;
        }),
      );
      expect(imported).toEqual({
        stop: "",
        hold: "Paused before Build",
        parked: "no usage left",
        notified: [
          { key: "done:x", data: "" },
          { key: "failed:y", data: "" },
        ],
        awaited: [{ key: "run-a.1", data: "" }],
        relaunch: '{"agent":"build"}',
        checks: [{ run: "", key: "c1", data: '{"id":"c1","run":"run-a"}' }],
        finished: [{ run: "", key: "c2", data: '{"id":"c2","run":"run-a"}' }],
      });
    }),
  ));

test("host rollback is retired past migration 45 and refuses upgraded databases without mutating state", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* records(RunRecords.use((one) => one.append("run-a", "steps.jsonl", ["{}"])));
      const refused = yield* rollbackAt(stateDir);
      expect(refused).not.toBe("rolled-back");
      expect(refused).not.toBe("not-migrated");
      expect(LAST_KNOWN_MIGRATION_ID).toBe(45);
      expect(yield* fs.exists(`${stateDir}/runs/run-a/steps.jsonl`)).toBe(false);
      expect(yield* records(RunRecords.use((one) => one.lines("run-a", "steps.jsonl")))).toEqual([
        "{}",
      ]);
    }),
  ));

test("keeping one Run's step times seeks only that Run's step lines", () =>
  runEffect(
    Effect.gen(function* () {
      yield* records(RunRecords.use((one) => one.append("run-a", STEPS_FILE, ["{}"])));
      const plan = yield* SqlClient.SqlClient.use((sql) =>
        sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${stepSamplesOf("run-a")} SELECT * FROM samples`,
          ["run-a"],
        ),
      ).pipe(Effect.provide(SqliteClient.layer({ filename: `${stateDir}/host.db` })));

      const seeks = Arr.filter(plan, (row) => Str.includes("collie_run_lines_kind")(row.detail));
      expect(seeks.length).toBe(2);
      expect(Arr.filter(seeks, (row) => !Str.includes("run=?")(row.detail))).toEqual([]);
    }),
  ));

const held = Effect.fn("test.held")(function* (runs: ReadonlyArray<string>) {
  const model = yield* makeRunModel(stateDir, "installation");
  yield* model.observe(Arr.map(runs, (id) => runFacts({ id })));
  return model;
});

const heldBy =
  (model: RunModelApi) =>
  <A, E>(effect: Effect.Effect<A, E, RunRecords>) =>
    effect.pipe(
      Effect.provide(recordsAt(stateDir)),
      Effect.provideService(StoreWrites, model.wrote),
      Effect.provideService(HeldRecords, model.heldRecords),
    );

const builtBy = (model: RunModelApi) =>
  Layer.build(recordsAt(stateDir)).pipe(
    Effect.map((built) => Context.get(built, RunRecords)),
    Effect.provideService(StoreWrites, model.wrote),
    Effect.provideService(HeldRecords, model.heldRecords),
  );

const issued = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let statements = 0;
    let probes = 0;
    const counting: Statement.Transformer = (self) =>
      Effect.sync(() => {
        if (isVersionProbe(self)) {
          probes++;
        } else {
          statements++;
        }
        return self;
      });
    const value = yield* read.pipe(Effect.provideService(Statement.CurrentTransformer, counting));
    return { value, statements, probes };
  });

const everyRead = (one: RunRecordsApi, run: string) =>
  Effect.all([
    one.fact(run, "intent.json"),
    one.factsUnder(run, "steering/"),
    one.control("hold", run),
    one.controlsOf("usage", run),
    one.controlsIn([run]),
    one.lines(run, "steps.jsonl"),
  ]);

const written = (one: RunRecordsApi, run: string) =>
  Effect.gen(function* () {
    yield* one.append(run, "steps.jsonl", ["1"]);
    yield* one.put(run, "intent.json", "{}");
    yield* one.put(run, "steering/progress/01.json", "01");
    yield* one.put(run, "steps-seen", "x");
    yield* one.setControl("hold", run, "held");
    yield* one.setControl("usage", run, "b", "agent-b");
    yield* one.setControl("usage", run, "a", "agent-a");
  });

const asWritten = (run: string) => {
  const returned: Effect.Success<ReturnType<typeof everyRead>> = [
    "{}",
    [{ name: "steering/progress/01.json", data: "01" }],
    "held",
    [
      { key: "agent-a", data: "a" },
      { key: "agent-b", data: "b" },
    ],
    new Map([
      [
        run,
        [
          { control: "hold", key: "", data: "held" },
          { control: "usage", key: "agent-a", data: "a" },
          { control: "usage", key: "agent-b", data: "b" },
        ],
      ],
    ]),
    ["1"],
  ];
  return returned;
};

test("legacy finding counts include zero and warm board reads stay batched across unrelated changes", () =>
  runEffect(
    Effect.gen(function* () {
      const runs = Arr.makeBy(30, (i) => `run-${i}`);
      const one = yield* builtBy(yield* held(runs));
      const fs = yield* FileSystem.FileSystem;
      const path = `${stateDir}/runs/run-0`;
      yield* fs.makeDirectory(path, { recursive: true });
      yield* fs.writeFileString(`${path}/findings.json`, '[{"title":"Expiry","severity":"major"}]');
      for (const id of runs) {
        yield* one.put(id, "terminal.json", "{}");
      }
      const project = materializeFindings(stateDir, runs).pipe(
        Effect.provideService(RunRecords, one),
      );
      yield* project;
      yield* fs.remove(`${path}/findings.json`);
      yield* project;
      const read = (ids: ReadonlyArray<string>) => {
        const board = readAhead(one, ids);
        return issued(withHeldBatch(Effect.forEach(ids, (id) => board.fact(id, OPEN_FINDINGS))));
      };
      const counts = yield* read(runs);
      expect(counts.value[0]).toBe("1");
      expect(counts.value[29]).toBe("0");
      expect(counts.statements).toBeLessThanOrEqual(1);
      expect((yield* read(runs)).statements).toBe(0);
      yield* one.put("run-0", OPEN_FINDINGS, "0");
      expect((yield* read(Arr.drop(runs, 1))).statements).toBe(0);
      expect((yield* read(runs)).value[0]).toBe("0");
    }).pipe(Effect.scoped),
  ));

test("a second readAhead over unchanged Runs issues zero journal SELECTs and a warm rebuild reads only seq deltas", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a", "run-b"]);
      const one = yield* builtBy(model);
      const journal = VERIFICATIONS_JOURNAL;
      const proof = (name: string, result: string, tail?: string) => {
        const base = { name, result, at: "2026-10-23T09:00:00.000Z" };
        return JSON.stringify(tail === undefined ? base : { ...base, tail });
      };
      yield* one.append("run-a", journal, [
        proof("a1", "pass", "stdout a1"),
        proof("a2", "fail", "stderr a2"),
      ]);
      yield* one.append("run-b", journal, [proof("b1", "pass")]);
      const read = (ids: ReadonlyArray<string>) => readAhead(one, ids).briefsOf(ids, journal);
      const first = yield* issued(read(["run-a", "run-b"]));
      expect(first.statements).toBe(1);
      expect(first.value.get("run-a")).toHaveLength(2);
      expect(first.value.get("run-a")![0]).not.toContain("stdout a1");
      expect(first.value.get("run-a")![1]).toContain("stderr a2");

      const second = yield* issued(read(["run-a", "run-b"]));
      expect(second.statements).toBe(0);
      expect(second.value.get("run-a")).toBe(first.value.get("run-a"));

      const schema = Schema.fromJsonString(
        Schema.Struct({
          name: Schema.String,
          result: Schema.String,
          at: Schema.String,
          tail: Schema.optionalKey(Schema.String),
        }),
      );
      const decoded = (ids: ReadonlyArray<string>) =>
        readBriefsByRun(ids, journal, schema).pipe(Effect.provideService(RunRecords, one));
      const firstProofs = yield* decoded(["run-a", "run-b"]);
      const secondProofs = yield* decoded(["run-a", "run-b"]);
      expect(secondProofs.get("run-a")![0]).toBe(firstProofs.get("run-a")![0]);
      expect(secondProofs.get("run-a")![1]).toBe(firstProofs.get("run-a")![1]);

      yield* one.append("run-a", journal, [proof("a3", "pass", "stdout a3")]);
      const captured: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const captureSql: Statement.Transformer = (self) =>
        Effect.sync(() => {
          if (!isVersionProbe(self)) {
            const [sqlText, params] = self.compile();
            captured.push([sqlText, params]);
          }
          return self;
        });
      const third = yield* read(["run-a", "run-b"]).pipe(
        Effect.provideService(Statement.CurrentTransformer, captureSql),
      );
      expect(captured).toHaveLength(1);
      expect(captured[0]![0]).toContain("WITH asked(run, after)");
      expect(captured[0]![0]).toContain("l.seq > asked.after");
      expect(captured[0]![1]).toContain(1);
      expect(third.get("run-a")).toHaveLength(3);
      expect(third.get("run-a")![2]).toContain("a3");
      const thirdProofs = yield* decoded(["run-a", "run-b"]);
      expect(thirdProofs.get("run-a")).toHaveLength(3);
      expect(thirdProofs.get("run-a")![0]).toBe(firstProofs.get("run-a")![0]);
      expect(thirdProofs.get("run-a")![1]).toBe(firstProofs.get("run-a")![1]);
      expect(thirdProofs.get("run-a")![2]?.name).toBe("a3");
    }).pipe(Effect.scoped),
  ));

test("warm verification and journal prefixes keep only the predecessor needed for decoding", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const one = yield* builtBy(model);
      const proof = (n: number) =>
        JSON.stringify({
          name: `p${n}`,
          result: "pass",
          at: "2026-10-23T09:00:00.000Z",
        });
      const progress = (n: number) => JSON.stringify({ kind: "progress", n });
      let latestBriefs: ReadonlyArray<string> = [];
      for (let n = 0; n < 100; n++) {
        yield* one.append("run-a", VERIFICATIONS_JOURNAL, [proof(n)]);
        latestBriefs =
          (yield* readAhead(one, ["run-a"]).briefsOf(["run-a"], VERIFICATIONS_JOURNAL)).get(
            "run-a",
          ) ?? [];
      }
      let slots = 0;
      let chain: ReadonlyArray<string> | undefined = latestBriefs;
      let depth = 0;
      while (chain !== undefined) {
        slots += chain.length;
        chain = linePrefixOf.get(chain);
        depth += 1;
      }
      expect(depth).toBeLessThanOrEqual(2);
      expect(slots).toBeLessThanOrEqual(latestBriefs.length * 2 - 1);

      let latestLines: ReadonlyArray<string> = [];
      for (let n = 0; n < 100; n++) {
        yield* one.append("run-a", "steps.jsonl", [progress(n)]);
        latestLines = yield* one.lines("run-a", "steps.jsonl");
      }
      slots = 0;
      chain = latestLines;
      depth = 0;
      while (chain !== undefined) {
        slots += chain.length;
        chain = linePrefixOf.get(chain);
        depth += 1;
      }
      expect(depth).toBeLessThanOrEqual(2);
      expect(slots).toBeLessThanOrEqual(latestLines.length * 2 - 1);
    }).pipe(Effect.scoped),
  ));

test("a mixed batch of a new Run and a changed held Run reads briefs in one query", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a", "run-b"]);
      const one = yield* builtBy(model);
      const proof = (name: string) =>
        JSON.stringify({ name, result: "pass", at: "2026-10-23T09:00:00.000Z" });
      yield* one.append("run-a", VERIFICATIONS_JOURNAL, [proof("a1")]);
      const first = yield* issued(
        readAhead(one, ["run-a"]).briefsOf(["run-a"], VERIFICATIONS_JOURNAL),
      );
      expect(first.statements).toBe(1);
      yield* one.append("run-a", VERIFICATIONS_JOURNAL, [proof("a2")]);
      yield* one.append("run-b", VERIFICATIONS_JOURNAL, [proof("b1")]);
      const mixed = yield* issued(
        readAhead(one, ["run-a", "run-b"]).briefsOf(["run-a", "run-b"], VERIFICATIONS_JOURNAL),
      );
      expect(mixed.statements).toBe(1);
      expect(mixed.value.get("run-a")).toHaveLength(2);
      expect(mixed.value.get("run-b")).toHaveLength(1);
    }).pipe(Effect.scoped),
  ));

test("warm verification delta reads handle more than SQLite's compound SELECT term limit", () =>
  runEffect(
    Effect.gen(function* () {
      const runs = Arr.makeBy(501, (i) => `run-${i}`);
      const model = yield* held(runs);
      const one = yield* builtBy(model);
      const proof = (n: number) =>
        JSON.stringify({
          name: `p${n}`,
          result: "pass",
          at: "2026-10-23T09:00:00.000Z",
        });
      yield* Effect.forEach(runs, (run, i) => one.append(run, VERIFICATIONS_JOURNAL, [proof(i)]), {
        discard: true,
      });
      const first = yield* issued(readAhead(one, runs).briefsOf(runs, VERIFICATIONS_JOURNAL));
      expect(first.statements).toBe(1);
      expect(first.value.size).toBe(501);
      yield* Effect.forEach(
        runs,
        (run, i) => one.append(run, VERIFICATIONS_JOURNAL, [proof(i + 501)]),
        { discard: true },
      );
      const second = yield* issued(readAhead(one, runs).briefsOf(runs, VERIFICATIONS_JOURNAL));
      expect(second.statements).toBe(1);
      expect(second.value.get("run-0")).toHaveLength(2);
      expect(second.value.get("run-500")).toHaveLength(2);
    }).pipe(Effect.scoped),
  ));

test("a held Run's facts, controls and journal lines are read from SQLite once until it is written; any other Run's every time", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      yield* heldBy(model)(
        Effect.gen(function* () {
          const one = yield* RunRecords;
          yield* written(one, "run-a");
          yield* written(one, "run-b");
          const first = yield* issued(everyRead(one, "run-a"));
          expect(first.value).toEqual(asWritten("run-a"));
          expect(yield* issued(everyRead(one, "run-a"))).toEqual({
            value: asWritten("run-a"),
            statements: 0,
            probes: 6,
          });
          for (const _ of [1, 2]) {
            expect(yield* issued(everyRead(one, "run-b"))).toEqual({
              value: asWritten("run-b"),
              statements: 6,
              probes: 0,
            });
          }
          yield* model.disable;
          expect((yield* issued(everyRead(one, "run-a"))).statements).toBe(6);
        }),
      );
    }),
  ));

test("a write to a held Run is read by the very next read, through its own model and through another linked to it", () =>
  runEffect(
    Effect.gen(function* () {
      const counter = new Int32Array(new SharedArrayBuffer(4));
      const told: Array<Effect.Effect<void>> = [];
      let door: RunModelApi | undefined;
      const engine = yield* makeRunModel(stateDir, "installation", {
        counter,
        epoch: "shared",
        touched: (id, seq, facts) => void told.push(Effect.sync(() => door!.heard(id, seq, facts))),
        invalidated: () => {},
        disabled: () => {},
      });
      door = yield* makeRunModel(stateDir, "installation", {
        counter,
        epoch: "shared",
        touched: () => {},
        invalidated: () => {},
        disabled: () => {},
      });
      const deliver = Effect.suspend(() => Effect.all(told.splice(0), { discard: true }));
      yield* engine.observe([runFacts({ id: "run-a" })]);
      yield* door.observe([runFacts({ id: "run-a" })]);
      const writer = yield* builtBy(engine);
      const reader = yield* builtBy(door);
      yield* written(writer, "run-a");
      yield* deliver;
      expect(yield* everyRead(writer, "run-a")).toEqual(asWritten("run-a"));
      expect(yield* everyRead(reader, "run-a")).toEqual(asWritten("run-a"));

      const writes: ReadonlyArray<Effect.Effect<void>> = [
        writer.put("run-a", "intent.json", '{"v":2}'),
        writer.put("run-a", "steering/progress/02.json", "02"),
        writer.setControl("hold", "run-a", null),
        writer.setControl("usage", "run-a", "c", "agent-a"),
        writer.append("run-a", "steps.jsonl", ["2"]),
      ];
      for (const write of writes) {
        yield* write;
        yield* deliver;
        expect(yield* everyRead(reader, "run-a")).toEqual(yield* everyRead(writer, "run-a"));
      }
      expect(yield* everyRead(reader, "run-a")).toEqual([
        '{"v":2}',
        [
          { name: "steering/progress/01.json", data: "01" },
          { name: "steering/progress/02.json", data: "02" },
        ],
        null,
        [
          { key: "agent-a", data: "c" },
          { key: "agent-b", data: "b" },
        ],
        new Map([
          [
            "run-a",
            [
              { control: "usage", key: "agent-a", data: "c" },
              { control: "usage", key: "agent-b", data: "b" },
            ],
          ],
        ]),
        ["1", "2"],
      ]);
    }).pipe(Effect.scoped),
  ));

test("a Run that leaves the Live set and comes back reads what was written while it was away", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      yield* heldBy(model)(
        Effect.gen(function* () {
          const one = yield* RunRecords;
          yield* written(one, "run-a");
          expect(yield* everyRead(one, "run-a")).toEqual(asWritten("run-a"));
          yield* model.observe([]);
          expect(yield* everyRead(one, "run-a")).toEqual(asWritten("run-a"));
          yield* one.put("run-a", "intent.json", '{"v":2}');
          yield* one.append("run-a", "steps.jsonl", ["2"]);
          yield* model.observe([runFacts({ id: "run-a" })]);
          const back = yield* issued(everyRead(one, "run-a"));
          expect(back.value[0]).toBe('{"v":2}');
          expect(back.value[5]).toEqual(["1", "2"]);
          expect(yield* issued(everyRead(one, "run-a"))).toMatchObject({
            statements: 0,
            probes: 6,
          });
        }),
      );
    }),
  ));

const plainly = () =>
  Layer.build(recordsAt(stateDir)).pipe(Effect.map((built) => Context.get(built, RunRecords)));

test("re-running one controls read of held Runs reads the controls as they are now", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const one = yield* builtBy(model);
      yield* one.setControl("hold", "run-a", "held");
      const read = one.controlsIn(["run-a"]);
      expect(yield* read).toEqual(
        new Map([["run-a", [{ control: "hold", key: "", data: "held" }]]]),
      );
      yield* one.setControl("hold", "run-a", null);
      expect(yield* read).toEqual(new Map());
    }).pipe(Effect.scoped),
  ));

test("a control written under one Run for another is read at once under the one it was written under", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a", "run-b"]);
      const one = yield* builtBy(model);
      const unlisted = yield* makeRunModel(stateDir, "installation");
      const before = yield* builtBy(unlisted);
      for (const [records, owner] of [
        [one, "run-b"],
        [before, ""],
      ] as const) {
        expect(yield* records.control("check", owner, "c1")).toBeNull();
        yield* records.setControl("check", owner, "v", "c1", "run-a");
        expect(yield* records.control("check", owner, "c1")).toBe("v");
        expect(yield* records.controlsOf("check", owner)).toEqual([{ key: "c1", data: "v" }]);
      }
    }).pipe(Effect.scoped),
  ));

test("a read begun before its Run left and came back keeps nothing it read", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const kept = model.heldRecords.kept<string>();
      const began = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const slow = yield* Effect.forkChild(
        kept(
          "run-a",
          "",
          Deferred.succeed(began, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("before"),
          ),
        ),
      );
      yield* Deferred.await(began);
      yield* model.observe([]);
      model.held(["run-a"], []);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(slow)).toBe("before");
      expect(yield* kept("run-a", "", Effect.succeed("after"))).toBe("after");
    }),
  ));

test("a read made while its Run was History is read from the model once the Run is held, and a batch of Runs that left is one statement", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held([]);
      const one = yield* builtBy(model);
      yield* written(one, "run-a");
      yield* written(one, "run-b");
      const reads = everyRead(one, "run-a");
      expect((yield* issued(reads)).statements).toBe(6);
      yield* model.observe([runFacts({ id: "run-a" }), runFacts({ id: "run-b" })]);
      const batch = one.controlsIn(["run-a", "run-b"]);
      yield* reads;
      expect(yield* issued(reads)).toEqual({ value: asWritten("run-a"), statements: 0, probes: 6 });
      yield* model.observe([]);
      expect((yield* issued(batch)).statements).toBe(1);
    }).pipe(Effect.scoped),
  ));

test("a read in flight while nothing leaves the Live set keeps what it read", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a", "run-b"]);
      const kept = model.heldRecords.kept<string>();
      const began = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const slow = yield* Effect.forkChild(
        kept(
          "run-a",
          "",
          Deferred.succeed(began, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as("read"),
          ),
        ),
      );
      yield* Deferred.await(began);
      model.gone([]);
      model.held([], []);
      model.held([], ["run-b"]);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(slow)).toBe("read");
      expect(yield* kept("run-a", "", Effect.succeed("again"))).toBe("read");
    }),
  ));

test("a Run the Live set drops and takes back keeps nothing it read before it left", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const kept = model.heldRecords.kept<string>();
      expect(yield* kept("run-a", "", Effect.succeed("before"))).toBe("before");
      model.held([], ["run-a"]);
      model.held(["run-a"], []);
      expect(yield* kept("run-a", "", Effect.succeed("after"))).toBe("after");
    }),
  ));

test("a held Run moved by the other model without a fact reads what moved it", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const one = yield* builtBy(model);
      const other = yield* plainly();
      expect(yield* one.fact("run-a", "intent.json")).toBeNull();
      yield* other.put("run-a", "intent.json", "{}");
      model.heard("run-a", 1_000_000, false);
      expect(yield* one.fact("run-a", "intent.json")).toBe("{}");
    }).pipe(Effect.scoped),
  ));

test("facts under a prefix past the Basic Multilingual Plane are the same held or not", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const one = yield* builtBy(model);
      yield* one.put("run-a", "\u{1F600}/name", "1");
      yield* one.put("run-a", "\u{1F600}x", "2");
      const under = [{ name: "\u{1F600}/name", data: "1" }];
      expect(yield* one.factsUnder("run-a", "\u{1F600}/")).toEqual(under);
      yield* model.observe([]);
      expect(yield* one.factsUnder("run-a", "\u{1F600}/")).toEqual(under);
    }).pipe(Effect.scoped),
  ));

const linked = Effect.fn("test.linked")(function* (runs: ReadonlyArray<string>) {
  const counter = new Int32Array(new SharedArrayBuffer(4));
  const version = new Int32Array(new SharedArrayBuffer(4));
  const told: Array<Effect.Effect<void>> = [];
  let door: RunModelApi | undefined;
  const engine = yield* makeRunModel(stateDir, "installation", {
    counter,
    epoch: "shared",
    touched: (id, seq, facts) => void told.push(Effect.sync(() => door!.heard(id, seq, facts))),
    invalidated: () => {},
    disabled: () => {},
    published: (now) => Atomics.store(version, 0, now),
  });
  door = yield* makeRunModel(stateDir, "installation", {
    counter,
    epoch: "shared",
    touched: () => {},
    invalidated: () => {},
    disabled: () => {},
    writerVersion: () => Atomics.load(version, 0),
  });
  const facts = Arr.map(runs, (id) => runFacts({ id }));
  yield* engine.observe(facts);
  yield* door.observe(facts);
  const built = yield* Layer.build(recordsAt(stateDir)).pipe(
    Effect.provideService(StoreWrites, engine.wrote),
    Effect.provideService(HeldRecords, engine.heldRecords),
  );
  const writer = Context.get(built, RunRecords);
  yield* dataVersion(Context.get(built, SqlClient.SqlClient), (now) =>
    Atomics.store(version, 0, now),
  );
  const reader = yield* Layer.build(recordsReadLayer(stateDir)).pipe(
    Effect.map((read) => Context.get(read, RunRecords)),
    Effect.provideService(HeldRecords, door.heldRecords),
  );
  const deliver = Effect.suspend(() => Effect.all(told.splice(0), { discard: true }));
  for (const run of runs) {
    yield* written(writer, run);
  }
  yield* deliver;
  for (const run of runs) {
    expect(yield* everyRead(reader, run)).toEqual(asWritten(run));
  }
  return { writer, registered: Context.get(built, Registered), reader, deliver };
});

test("a host commit that moves one held Run leaves the door's kept answers for the other in place", () =>
  runEffect(
    fastForward(
      Effect.gen(function* () {
        const { writer, reader, deliver } = yield* linked(["run-a", "run-b"]);
        yield* writer.put("run-a", "intent.json", '{"v":2}');
        yield* deliver;
        yield* everyRead(writer, "run-a");
        expect(yield* issued(everyRead(reader, "run-b"))).toMatchObject({
          value: asWritten("run-b"),
          statements: 0,
        });
        expect((yield* everyRead(reader, "run-a"))[0]).toBe('{"v":2}');
      }).pipe(Effect.scoped),
    ),
  ));

test("a host commit that moves no Run leaves every answer the door kept in place", () =>
  runEffect(
    fastForward(
      Effect.gen(function* () {
        const { writer, registered, reader, deliver } = yield* linked(["run-a", "run-b"]);
        yield* writer.setControl("check", "", "v", "c1");
        yield* deliver;
        yield* everyRead(writer, "run-a");
        yield* registered.all;
        for (const run of ["run-a", "run-b"]) {
          expect(yield* issued(everyRead(reader, run))).toMatchObject({
            value: asWritten(run),
            statements: 0,
          });
        }
      }).pipe(Effect.scoped),
    ),
  ));

for (const [through, looks] of [
  [
    "a held read",
    (one: { writer: RunRecordsApi }) => Effect.asVoid(one.writer.fact("run-a", "intent.json")),
  ],
  [
    "its agents' register",
    (one: { registered: RegisteredApi }) => Effect.asVoid(one.registered.all),
  ],
] as const) {
  test(`a commit by another writer drops every answer the door kept once the host's writer has looked through ${through}`, () =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const one = yield* linked(["run-a", "run-b"]);
          const other = yield* plainly();
          yield* other.put("run-a", "intent.json", '{"v":3}');
          yield* other.put("run-b", "intent.json", '{"v":3}');
          yield* looks(one);
          for (const run of ["run-a", "run-b"]) {
            const again = yield* issued(everyRead(one.reader, run));
            expect(again.value[0]).toBe('{"v":3}');
            expect(again.statements).toBeGreaterThan(0);
          }
        }).pipe(Effect.scoped),
      ),
    ));
}

test("a held batch probes data_version once across reads, sees host writes at once, and sees external commits after", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const built = yield* Layer.build(recordsAt(stateDir)).pipe(
        Effect.provideService(StoreWrites, model.wrote),
        Effect.provideService(HeldRecords, model.heldRecords),
      );
      const one = Context.get(built, RunRecords);
      yield* written(one, "run-a");
      expect(yield* everyRead(one, "run-a")).toEqual(asWritten("run-a"));

      const batched = yield* issued(
        withHeldBatch(
          withHeldBatch(everyRead(one, "run-a")).pipe(
            Effect.tap(() => one.put("run-a", "intent.json", '{"v":2}')),
            Effect.flatMap(() => one.fact("run-a", "intent.json")),
          ),
        ).pipe(Effect.provide(built), Effect.provideService(HeldRecords, model.heldRecords)),
      );
      expect(batched.value).toBe('{"v":2}');
      expect(batched.probes).toBe(1);

      const other = yield* plainly();
      yield* other.put("run-a", "intent.json", '{"v":3}');
      expect(yield* one.fact("run-a", "intent.json")).toBe('{"v":3}');
    }).pipe(Effect.scoped),
  ));

test("a held Run's journal decodes once per cached lines array and drops when a line is appended", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const one = yield* builtBy(model);
      const schema = Schema.fromJsonString(Schema.Struct({ n: Schema.Finite }));
      const at = runJournal(`${stateDir}/runs/run-a`, "items.jsonl");
      yield* one.append("run-a", "items.jsonl", ['{"n":1}', '{"n":2}']);

      const first = yield* readRunJournalWhole(at, schema).pipe(
        Effect.provideService(RunRecords, one),
      );
      const second = yield* readRunJournalWhole(at, schema).pipe(
        Effect.provideService(RunRecords, one),
      );
      expect(second.lines[0]).toBe(first.lines[0]);
      first.lines.push({ n: 99 });
      const third = yield* readRunJournalWhole(at, schema).pipe(
        Effect.provideService(RunRecords, one),
      );
      expect(third.lines).toEqual([{ n: 1 }, { n: 2 }]);

      yield* one.append("run-a", "items.jsonl", ['{"n":3}']);
      const fourth = yield* readRunJournalWhole(at, schema).pipe(
        Effect.provideService(RunRecords, one),
      );
      expect(fourth.lines).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    }).pipe(Effect.scoped),
  ));

test("a recovery round reads all cold conflict targets together and no warm ones from SQL", () =>
  runEffect(
    Effect.gen(function* () {
      const runs = ["run-a", "run-b"];
      const one = yield* builtBy(yield* held(runs));
      yield* one.put("run-a", "conflict.json", "first");
      yield* one.put("run-b", "conflict.json", "second");
      const read = conflictFacts(runs).pipe(Effect.provideService(RunRecords, one));
      const cold = yield* issued(read);
      yield* one.fact("run-a", "conflict.json");
      yield* one.fact("run-b", "conflict.json");
      const warm = yield* issued(read);
      expect([cold.statements, warm.statements]).toEqual([1, 0]);
      expect(warm.value).toEqual(
        new Map([
          ["run-a", "first"],
          ["run-b", "second"],
        ]),
      );
    }).pipe(Effect.scoped),
  ));

test("factsOf and linesOf answer warm held Runs from memory and batch-query only cold or unheld Runs", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const one = yield* builtBy(model);
      yield* written(one, "run-a");
      yield* written(one, "run-b");
      expect(yield* one.fact("run-a", "intent.json")).toBe("{}");
      expect(yield* one.lines("run-a", "steps.jsonl")).toEqual(["1"]);

      const warmFacts = yield* issued(one.factsOf(["run-a"], "intent.json"));
      expect(warmFacts.value).toEqual(new Map([["run-a", "{}"]]));
      expect(warmFacts.statements).toBe(0);
      expect(warmFacts.probes).toBe(1);

      const warmLines = yield* issued(one.linesOf(["run-a"], "steps.jsonl"));
      expect(warmLines.value).toEqual(new Map([["run-a", ["1"]]]));
      expect(warmLines.statements).toBe(0);
      expect(warmLines.probes).toBe(1);

      const mixed = yield* issued(one.factsOf(["run-a", "run-b"], "intent.json"));
      expect(mixed.value).toEqual(
        new Map([
          ["run-a", "{}"],
          ["run-b", "{}"],
        ]),
      );
      expect(mixed.statements).toBe(1);
    }).pipe(Effect.scoped),
  ));

test("untilControl ignores non-control writes and wakes as soon as a waited control is set", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const one = yield* builtBy(model);
      const waiting = yield* Effect.forkChild(one.untilControl("run-a", ["stop"]));
      yield* Effect.yieldNow;
      yield* one.append("run-a", "steps.jsonl", ['{"kind":"enter"}']);
      yield* one.put("run-a", "intent.json", '{"v":1}');
      yield* one.touch("run-a");
      yield* Effect.yieldNow;
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* one.setControl("stop", "run-a", "1");
      yield* Fiber.join(waiting);
    }).pipe(Effect.scoped),
  ));

test("per-topic invalidation keeps unrelated journals, facts, and controls warm while advancing external Run revision", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const one = yield* builtBy(model);
      yield* one.append("run-a", "steps.jsonl", ["s1"]);
      yield* one.append("run-a", "evidence/metrics.jsonl", ["m1"]);
      yield* one.put("run-a", "intent.json", '{"v":1}');
      yield* one.setControl("hold", "run-a", "1");

      expect(yield* one.lines("run-a", "steps.jsonl")).toEqual(["s1"]);
      expect(yield* one.lines("run-a", "evidence/metrics.jsonl")).toEqual(["m1"]);
      expect(yield* one.fact("run-a", "intent.json")).toBe('{"v":1}');
      expect(yield* one.control("hold", "run-a")).toBe("1");

      const revBefore = model.revision("run-a").seq;
      yield* one.append("run-a", "steps.jsonl", ["s2"]);
      expect(model.revision("run-a").seq).toBeGreaterThan(revBefore);

      const metricsAfterStep = yield* issued(one.lines("run-a", "evidence/metrics.jsonl"));
      const factAfterStep = yield* issued(one.fact("run-a", "intent.json"));
      const controlAfterStep = yield* issued(one.control("hold", "run-a"));
      expect(metricsAfterStep.statements).toBe(0);
      expect(factAfterStep.statements).toBe(0);
      expect(controlAfterStep.statements).toBe(0);
      expect(yield* one.lines("run-a", "steps.jsonl")).toEqual(["s1", "s2"]);

      yield* one.setControl("hold", "run-a", null);
      expect((yield* issued(one.lines("run-a", "steps.jsonl"))).statements).toBe(0);
      expect((yield* issued(one.fact("run-a", "intent.json"))).statements).toBe(0);
      expect(yield* one.control("hold", "run-a")).toBeNull();

      yield* one.put("run-a", "intent.json", '{"v":2}');
      expect((yield* issued(one.lines("run-a", "steps.jsonl"))).statements).toBe(0);
      expect((yield* issued(one.control("hold", "run-a"))).statements).toBe(0);
      expect(yield* one.fact("run-a", "intent.json")).toBe('{"v":2}');

      model.wrote(["run-a"], "all");
      expect((yield* issued(one.lines("run-a", "steps.jsonl"))).statements).toBe(1);
      expect((yield* issued(one.fact("run-a", "intent.json"))).statements).toBe(1);
      expect((yield* issued(one.control("hold", "run-a"))).statements).toBe(1);
    }).pipe(Effect.scoped),
  ));

test("appending to a held journal reads only seq > lastSeq deltas, reuses decoded prefix objects, and preserves half-written-line corruption parity", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const one = yield* builtBy(model);
      const schema = Schema.fromJsonString(Schema.Struct({ n: Schema.Finite }));
      const at = runJournal(`${stateDir}/runs/run-a`, "delta.jsonl");
      const initial = Arr.map(Arr.range(1, 50), (n) => `{"n":${n}}`);
      yield* one.append("run-a", "delta.jsonl", initial);

      const first = yield* readRunJournalWhole(at, schema).pipe(
        Effect.provideService(RunRecords, one),
      );
      expect(first.lines).toHaveLength(50);
      expect(first.corrupt).toBe(0);

      const captured: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const captureSql: Statement.Transformer = (self) =>
        Effect.sync(() => {
          if (!isVersionProbe(self)) {
            const [sqlText, params] = self.compile();
            captured.push([sqlText, params]);
          }
          return self;
        });

      yield* one.append("run-a", "delta.jsonl", ['{"n":51}']);
      const second = yield* readRunJournalWhole(at, schema).pipe(
        Effect.provideService(RunRecords, one),
        Effect.provideService(Statement.CurrentTransformer, captureSql),
      );
      expect(second.lines).toHaveLength(51);
      expect(second.lines[0]).toBe(first.lines[0]);
      expect(second.lines[49]).toBe(first.lines[49]);
      expect(second.lines[50]).toEqual({ n: 51 });
      expect(captured).toHaveLength(1);
      expect(captured[0]![0]).toContain("seq > ?");
      expect(captured[0]![1]).toContain(49);

      const badAt = runJournal(`${stateDir}/runs/run-a`, "half.jsonl");
      yield* one.append("run-a", "half.jsonl", ['{"n":1}', '{"bad']);
      const h1 = yield* readRunJournalWhole(badAt, schema).pipe(
        Effect.provideService(RunRecords, one),
      );
      expect(h1).toEqual({ lines: [{ n: 1 }], corrupt: 0 });

      yield* one.append("run-a", "half.jsonl", ['{"n":2}']);
      const h2 = yield* readRunJournalWhole(badAt, schema).pipe(
        Effect.provideService(RunRecords, one),
      );
      expect(h2).toEqual({ lines: [{ n: 1 }, { n: 2 }], corrupt: 1 });
      expect(h2.lines[0]).toBe(h1.lines[0]);

      yield* one.append("run-a", "half.jsonl", ['{"bad2']);
      const h3 = yield* readRunJournalWhole(badAt, schema).pipe(
        Effect.provideService(RunRecords, one),
      );
      expect(h3).toEqual({ lines: [{ n: 1 }, { n: 2 }], corrupt: 1 });

      yield* one.append("run-a", "half.jsonl", ['{"n":3}']);
      const h4 = yield* readRunJournalWhole(badAt, schema).pipe(
        Effect.provideService(RunRecords, one),
      );
      expect(h4).toEqual({ lines: [{ n: 1 }, { n: 2 }, { n: 3 }], corrupt: 2 });

      captured.length = 0;
      model.hold(new Set());
      model.hold(new Set(["run-a"]));
      const afterEvict = yield* readRunJournalWhole(badAt, schema).pipe(
        Effect.provideService(RunRecords, one),
        Effect.provideService(Statement.CurrentTransformer, captureSql),
      );
      expect(afterEvict).toEqual({ lines: [{ n: 1 }, { n: 2 }, { n: 3 }], corrupt: 2 });
      expect(captured).toHaveLength(1);
      expect(captured[0]![0]).not.toContain("seq > ?");
    }).pipe(Effect.scoped),
  ));

test("listLiveTasks excludes archived tasks, serves warm hits with 0 SQL, and invalidates on write or archive", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const built = yield* Layer.build(recordsAt(stateDir)).pipe(
        Effect.provideService(StoreWrites, model.wrote),
        Effect.provideService(HeldRecords, model.heldRecords),
      );
      yield* Effect.gen(function* () {
        yield* writeTask({
          id: "t-live",
          workspace: null,
          label: "proj | Live",
          cwd: "/repo",
          created_at: "2026-10-30T09:00:00Z",
          queued_at: "2026-10-30T09:00:00Z",
        });
        yield* writeTask({
          id: "t-arch",
          workspace: null,
          label: "proj | Archived",
          cwd: "/repo",
          created_at: "2026-10-30T08:00:00Z",
        });
        const first = yield* issued(listLiveTasks);
        expect(Arr.map(first.value, (t) => t.id)).toEqual(["t-live", "t-arch"]);
        expect(first.statements).toBe(1);

        const warm = yield* issued(listLiveTasks);
        expect(warm.statements).toBe(0);
        expect(warm.value).toBe(first.value);

        const cardRows = yield* CardRows;
        yield* cardRows.write([], [], [{ task: "t-arch", at: 1_700_000_000_000 }]);

        const afterArchive = yield* issued(listLiveTasks);
        expect(afterArchive.statements).toBe(1);
        expect(Arr.map(afterArchive.value, (t) => t.id)).toEqual(["t-live"]);
      }).pipe(Effect.provideContext(built));
    }).pipe(Effect.scoped),
  ));

test("listProjects serves a second board pass from memory without re-decoding, and reads again after a write", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const built = yield* Layer.build(recordsAt(stateDir)).pipe(
        Effect.provideService(StoreWrites, model.wrote),
        Effect.provideService(HeldRecords, model.heldRecords),
      );
      yield* Effect.gen(function* () {
        const description = {
          text: Str.repeat("A long Project description. ", 1000),
          revision: 1,
          at: "2026-10-30T09:30:00Z",
          by: "operator",
        };
        yield* writeProject({
          id: "project-described",
          name: "Described",
          created_at: "2026-10-30T09:00:00Z",
          description,
        });
        yield* writeProject({
          id: "project-plain",
          name: "Plain",
          created_at: "2026-10-30T08:00:00Z",
        });
        const first = yield* issued(listProjects);
        expect(Arr.map(first.value, (one) => one.id)).toEqual([
          "project-described",
          "project-plain",
        ]);
        expect(first.value[0]?.description?.at).toBe("2026-10-30T09:30:00Z");
        expect(first.statements).toBe(1);

        const warm = yield* issued(listProjects);
        expect(warm.statements).toBe(0);
        expect(warm.value).toBe(first.value);

        yield* writeProject({
          id: "project-plain",
          name: "Plain",
          created_at: "2026-10-30T08:00:00Z",
          starred_at: "2026-10-30T10:00:00Z",
        });
        const afterWrite = yield* issued(listProjects);
        expect(afterWrite.statements).toBe(1);
        expect(afterWrite.value[1]?.starred_at).toBe("2026-10-30T10:00:00Z");
      }).pipe(Effect.provideContext(built));
    }).pipe(Effect.scoped),
  ));

test("store.run answers warm held Runs from memory with 0 SQL and reflects collie_runs mutations immediately", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-cached"]);
      const built = yield* Layer.build(recordsAt(stateDir)).pipe(
        Effect.provideService(StoreWrites, model.wrote),
        Effect.provideService(HeldRecords, model.heldRecords),
      );
      const store = Context.get(built, Store);
      yield* store.admit({
        run: "run-cached",
        request: "req-cached",
        workflow: "implement",
        project: "/repo",
        input: { goal: "ship" },
        generation: "g1",
        execution: "exec-cached",
        task: "t-cached",
        parent: null,
        provenance: {},
        options: {},
      });

      const first = yield* issued(store.run("run-cached"));
      expect(first.statements).toBe(1);
      expect(first.value?.accepted).toBeNull();

      const warm = yield* issued(store.run("run-cached"));
      expect(warm.statements).toBe(0);
      expect(warm.value).toBe(first.value);

      yield* store.accepted("run-cached");
      const afterAccept = yield* issued(store.run("run-cached"));
      expect(afterAccept.statements).toBe(1);
      expect(afterAccept.value?.accepted).not.toBeNull();
    }).pipe(Effect.scoped),
  ));

test("materialized hot journal projections stay atomically consistent with appends and serve warm held reads with 0 SQL", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-proj"]);
      const one = yield* builtBy(model);

      yield* one.append("run-proj", "steps.jsonl", [
        '{"kind":"enter","key":"build#1","step":{"id":"build"},"at":"2026-10-01T00:00:00Z"}',
      ]);
      expect(yield* one.stepState!("run-proj")).toEqual({
        run: "run-proj",
        current_step: "build",
        current_key: "build#1",
        entered_at: "2026-10-01T00:00:00Z",
        last_kind: "enter",
        last_at: "2026-10-01T00:00:00Z",
        step_count: 1,
      });
      expect((yield* issued(one.stepState!("run-proj"))).statements).toBe(0);

      yield* one.append("run-proj", "steps.jsonl", [
        '{"kind":"leave","key":"build#1","at":"2026-10-01T00:01:00Z"}',
      ]);
      expect(yield* one.stepState!("run-proj")).toEqual({
        run: "run-proj",
        current_step: null,
        current_key: null,
        entered_at: null,
        last_kind: "leave",
        last_at: "2026-10-01T00:01:00Z",
        step_count: 1,
      });

      yield* one.append("run-proj", "evidence/steering/verifications.jsonl", [
        '{"name":"unit","result":"fail","at":"2026-10-01T00:00:10Z","seconds":1.5,"tail":"err1"}',
        '{"name":"unit","result":"pass","at":"2026-10-01T00:00:20Z","seconds":1.2,"tail":"ok"}',
        '{"name":"lint","result":"fail","at":"2026-10-01T00:00:30Z","seconds":0.8,"tail":"bad"}',
      ]);
      const latestVers = yield* one.latestVerifications!("run-proj");
      expect(Arr.map(latestVers, (r) => [r.name, r.result])).toEqual([
        ["unit", "pass"],
        ["lint", "fail"],
      ]);
      expect(latestVers[0]!.line).not.toContain("ok");
      expect(latestVers[1]!.line).toContain("bad");
      expect((yield* issued(one.latestVerifications!("run-proj"))).statements).toBe(0);

      yield* one.append("run-proj", "steering/cards.jsonl", [
        '{"id":"c1","kind":"round","step":"build","at":"2026-10-01T00:00:40Z"}',
        '{"id":"c2","kind":"final","step":"review","at":"2026-10-01T00:00:50Z"}',
      ]);
      const card = yield* one.cardLatest!("run-proj");
      expect(card?.id).toBe("c2");
      expect(card?.kind).toBe("final");
      expect(card?.final_at).toBe("2026-10-01T00:00:50Z");
      expect((yield* issued(one.cardLatest!("run-proj"))).statements).toBe(0);

      yield* one.append("run-proj", "evidence/metrics.jsonl", [
        '{"kind":"halt","at":"2026-10-01T00:01:00Z","park":"p1","subject":"s","value":0,"note":""}',
        '{"kind":"recovery","recoveryId":"r1","at":"2026-10-01T00:01:05Z","subject":"s","value":0,"note":"","outcome":"recovered"}',
      ]);
      const rec = yield* one.recoveryState!("run-proj");
      expect(rec?.last_halt_at).toBe("2026-10-01T00:01:00Z");
      expect(rec?.last_halt_park).toBe("p1");
      expect(rec?.recovery_count).toBe(1);
      expect(rec?.recent_json).toContain('"recoveryId":"r1"');
      expect((yield* issued(one.recoveryState!("run-proj"))).statements).toBe(0);
    }).pipe(Effect.scoped),
  ));

test("a held Run's latest Disposition is read once, then served decoded with no SQL until it moves", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a", "run-b"]);
      const one = yield* builtBy(model);
      yield* one.append("run-a", "steering/disposition.jsonl", [
        '{"at":"2026-12-09T10:00:00Z","by":"mk","kind":"abandoned","ref":"none","note":null}',
      ]);
      yield* one.append("run-b", "steering/disposition.jsonl", [
        '{"at":"2026-12-09T10:00:00Z","by":"mk","kind":"merged","ref":"none","note":null}',
      ]);
      const cold = yield* issued(one.dispositionsOf(["run-a", "run-b"]));
      const warm = yield* issued(one.dispositionsOf(["run-a", "run-b"]));
      expect([cold.statements, warm.statements]).toEqual([1, 0]);
      expect(cold.value.get("run-a")?.kind).toBe("abandoned");
      expect(warm.value.get("run-a")).toBe(cold.value.get("run-a"));
      yield* one.append("run-b", "steering/disposition.jsonl", [
        '{"at":"2026-12-09T10:00:00Z","by":"mk","kind":"abandoned","ref":"none","note":null}',
      ]);
      const moved = yield* issued(one.dispositionsOf(["run-a", "run-b"]));
      expect(moved.statements).toBe(1);
      expect([moved.value.get("run-a")?.kind, moved.value.get("run-b")?.kind]).toEqual([
        "abandoned",
        "abandoned",
      ]);
    }).pipe(Effect.scoped),
  ));

test("a held Run's Disposition is not kept as current when its journal moves while the read is in flight", () =>
  runEffect(
    Effect.gen(function* () {
      const model = yield* held(["run-a"]);
      const one = yield* builtBy(model);
      yield* one.append("run-a", "steering/disposition.jsonl", [
        '{"at":"2026-12-09T10:00:00Z","by":"mk","kind":"abandoned","ref":"none","note":null}',
      ]);
      let moved = false;
      const racing = yield* one.dispositionsOf(["run-a"]).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.sync(() => {
            if (!moved && Str.includes("collie_run_disposition_latest")(statement.compile()[0])) {
              moved = true;
              model.wrote(["run-a"], journalTopic("steering/disposition.jsonl"));
            }
            return statement;
          }),
        ),
      );
      expect([moved, racing.get("run-a")?.kind]).toEqual([true, "abandoned"]);
      expect((yield* issued(one.dispositionsOf(["run-a"]))).statements).toBe(1);
    }).pipe(Effect.scoped),
  ));
