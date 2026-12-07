import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Struct from "effect/Struct";
import { heapStats } from "bun:jsc";
import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber, FileSystem, Layer, Schema } from "effect";
import { TaskView } from "../src/board-model";
import { buildBoard } from "../src/board";
import { readEnv } from "../src/env";
import { makeRunModel, RunModel, runModelLayer, STRAYS_KEPT } from "../src/run-model";
import { writeTask } from "../src/task";
import { epochMs } from "../src/time";
import { readWatchJournal, recordWatchEvent } from "../src/watch-journal";
import { runEffect } from "./support/effect";
import { madeRun, recordsAt, runFacts } from "./support/records";

const RUNS = 500;

test("a forge poll is journaled without invalidating the board's Run model", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      yield* Effect.gen(function* () {
        const model = yield* RunModel;
        model.takeMoved();
        expect(yield* readWatchJournal(dir)).toEqual([]);
        const poll = {
          _tag: "poll" as const,
          at: "2026-10-30T09:00:00Z",
          mr: "github.com/owner/project!1",
          source: "task" as const,
          result: "failed" as const,
          attempts: 1,
          rateLimit: 0,
          forge: "github.com",
          head: null,
        };
        yield* recordWatchEvent(dir)(poll);
        expect(yield* readWatchJournal(dir)).toEqual([poll]);
        expect(model.takeMoved()).toEqual({ all: false, names: new Set() });
      }).pipe(Effect.provide(runModelLayer(dir, "installation")));
    }),
  ));

const card: (over?: Partial<TaskView>) => TaskView = (over = {}) => ({
  id: "t1",
  name: "Work",
  project: "project",
  state: "active",
  steps: [],
  sentence: "Working.",
  age: "1m",
  drift: null,
  held: null,
  heldBy: null,
  decision: null,
  agents: [],
  children: [],
  mr: null,
  branch: null,
  disposition: null,
  landed: false,
  ended: null,
  mrState: null,
  planReady: false,
  offer: null,
  run: "b",
  runs: ["b", "a"],
  at: 0,
  ...over,
});

test("a change to one Run re-reads only that Run's files, and the board still equals one read from disk", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: "/project" });
      const runs = yield* Effect.forEach(Arr.range(1, RUNS), (n) =>
        Effect.gen(function* () {
          const task = `task-${n}`;
          yield* writeTask({
            id: task,
            workspace: "w1",
            label: `project | Work ${n}`,
            cwd: "/project",
            created_at: "2026-10-30T09:00:00Z",
          });
          const run = yield* madeRun(dir, {
            id: `r${n}`,
            task,
            state: n % 2 === 0 ? "succeeded" : "running",
            created: "2026-10-30T09:00:00Z",
          });
          yield* fs.writeFileString(`${run.dir}/log.txt`, "started\n");
          return run;
        }),
      );
      const reads: Array<string> = [];
      const logged = (path: string) => Effect.sync(() => reads.push(path));
      const model = yield* makeRunModel(dir, "installation").pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (path, encoding) =>
            logged(path).pipe(Effect.andThen(fs.readFileString(path, encoding))),
          readDirectory: (path, options) =>
            logged(path).pipe(Effect.andThen(fs.readDirectory(path, options))),
          exists: (path) => logged(path).pipe(Effect.andThen(fs.exists(path))),
          stat: (path) => logged(path).pipe(Effect.andThen(fs.stat(path))),
        }),
      );
      const now = epochMs("2026-10-30T10:00:00Z");
      const build = (through: FileSystem.FileSystem) =>
        buildBoard({
          env,
          runs,
          now,
          registered: [],
          offers: () => Effect.succeed([]),
        }).pipe(Effect.provideService(FileSystem.FileSystem, through));
      yield* build(model.reading);
      expect(reads.length).toBeGreaterThan(RUNS);

      reads.length = 0;
      const changed = runs[41]!;
      yield* model.writing.makeDirectory(`${changed.dir}/plan/issues`, { recursive: true });
      yield* model.writing.writeFileString(`${changed.dir}/plan/issues/01-next.md`, "# Next\n");
      const fromModel = yield* build(model.reading);

      const own = [changed.dir, changed.evidence, `${dir}/agents/${changed.id}`];
      const elsewhere = Arr.filter(
        reads,
        (path) => !Arr.some(own, (mine) => path === mine || Str.startsWith(`${mine}/`)(path)),
      );
      expect(elsewhere).toEqual([]);
      expect(Arr.some(reads, Str.startsWith(changed.dir))).toBe(true);
      expect(fromModel).toEqual(yield* build(fs));
    }),
  ));

test("a Task written moves the Revision of its Runs, and no other Run's", () =>
  runEffect(
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "collie-run-model-",
      });
      yield* Effect.gen(function* () {
        const model = yield* RunModel;
        yield* model.observe([
          runFacts({ id: "r1", task: "t1", dir: `${dir}/runs/r1` }),
          runFacts({ id: "r2", task: "t2", dir: `${dir}/runs/r2` }),
        ]);
        const before = [model.revision("r1").seq, model.revision("r2").seq];
        yield* writeTask({
          id: "t1",
          workspace: "w1",
          label: "project | Work",
          cwd: "/project",
          created_at: "2026-10-30T09:00:00Z",
        });
        expect(model.revision("r1").seq).toBeGreaterThan(before[0]!);
        expect(model.revision("r2").seq).toBe(before[1]!);
      }).pipe(
        Effect.provide(recordsAt(dir).pipe(Layer.provideMerge(runModelLayer(dir, "installation")))),
      );
    }),
  ));

test("a Run the model no longer observes keeps none of its reads", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      const log = `${dir}/runs/r1/log`;
      yield* fs.makeDirectory(`${dir}/runs/r1`, { recursive: true });
      yield* fs.writeFileString(log, "one\n");
      yield* model.observe([runFacts({ id: "r1", task: "t1", dir: `${dir}/runs/r1` })]);
      expect(yield* model.reading.readFileString(log)).toBe("one\n");
      yield* fs.writeFileString(log, "two\n");
      expect(yield* model.reading.readFileString(log)).toBe("one\n");

      yield* model.observe([]);

      expect(yield* model.reading.readFileString(log)).toBe("two\n");
    }),
  ));

test("a Run outside the observed Live set is read from disk and noted nowhere", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      const log = `${dir}/runs/r2/log`;
      yield* fs.makeDirectory(`${dir}/runs/r2`, { recursive: true });
      yield* fs.writeFileString(log, "one\n");
      yield* model.observe([runFacts({ id: "r1", task: "t1", dir: `${dir}/runs/r1` })]);

      expect(yield* model.reading.readFileString(log)).toBe("one\n");
      yield* fs.writeFileString(log, "two\n");
      expect(yield* model.reading.readFileString(log)).toBe("two\n");
      yield* model.note([runFacts({ id: "r2", task: "t2", dir: `${dir}/runs/r2` })]);
      expect(model.indexes().byTask.has("t2")).toBe(false);
    }),
  ));

test("a record of a Run the model does not hold moves no revision when it changes", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      model.hold(new Set(["r1"]));
      const before = model.revision("r2");

      model.stampRecord("r2-record", "r2", [], "one");
      model.stampRecord("r2-record", "r2", [], "two");

      expect(model.revision("r2")).toEqual(before);
    }),
  ));

test("a Step finish of a Run that left the Live set is stamped anew once it is back; one never held is kept", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      model.hold(new Set(["r1"]));
      model.finishedAt("r1", "build", 5);
      model.finishedAt("r2", "build", 6);

      model.hold(new Set());
      model.hold(new Set(["r1", "r2"]));

      expect(model.finishedAt("r1", "build", 20)).toBe(20);
      expect(model.finishedAt("r2", "build", 21)).toBe(6);
    }),
  ));

test("a Step finish of a Run the model does not hold is kept", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      model.hold(new Set(["other"]));

      const first = model.finishedAt("r", "s");

      expect(model.finishedAt("r", "s", 99)).toBe(first);
    }),
  ));

test("a model keeps the finishes and revisions of only so many Runs it does not hold", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      model.hold(new Set(["live"]));
      model.finishedAt("live", "s", 1);

      for (const n of Arr.range(0, STRAYS_KEPT)) {
        model.finishedAt(`r${n}`, "s");
      }

      expect(model.revision("r0").seq).toBe(0);
      expect(model.finishedAt("r0", "s", 7)).toBe(7);
      expect(model.revision(`r${STRAYS_KEPT}`).seq).toBeGreaterThan(0);
      expect(model.finishedAt("live", "s", 9)).toBe(1);
    }),
  ));

test("a Task card whose Runs all left the Live set is kept by no stamp", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      const view = card();
      model.hold(new Set(["a", "b"]));
      const [first] = model.stamp([view]);

      model.hold(new Set(["c"]));

      expect(model.stamp([view])[0]).not.toBe(first);
    }),
  ));

test("a plan rendered for a Run that left the Live set mid-render is kept nowhere", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      model.hold(new Set(["r1"]));
      const rendering = model.plansOf("r1");

      model.hold(new Set());
      rendering?.set("r1:1", { stamps: "s", plan: null });
      model.hold(new Set(["r1"]));

      expect(model.plansOf("r1")?.get("r1:1")).toBeUndefined();
    }),
  ));

test("files the model keeps as missing read as missing, and keep no Error alive", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      yield* model.observe([runFacts({ id: "r1", task: "t1", dir: `${dir}/runs/r1` })]);
      const missing = (n: number) =>
        model.reading.readFileString(`${dir}/runs/r1/missing-${n}.md`).pipe(
          Effect.flip,
          Effect.map((error) => error.reason._tag),
        );
      const errors = () => {
        Bun.gc(true);
        return heapStats().objectTypeCounts["Error"] ?? 0;
      };
      yield* missing(-1);
      const before = errors();

      const first = yield* Effect.forEach(Arr.range(0, 299), missing);
      const again = yield* Effect.forEach(Arr.range(0, 299), missing);

      expect(new Set([...first, ...again])).toEqual(new Set(["NotFound"]));
      expect(errors() - before).toBeLessThan(100);
    }),
  ));

test("a read kept while another Run's file changed is read from disk once", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const file = `${dir}/runs/r1/log.txt`;
      yield* fs.makeDirectory(`${dir}/runs/r1`, { recursive: true });
      yield* fs.writeFileString(file, "started\n");
      const gate = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      let reads = 0;
      const model = yield* makeRunModel(dir, "installation").pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (path, encoding) =>
            path === file
              ? Effect.sync(() => reads++).pipe(
                  Effect.andThen(Deferred.succeed(reading, undefined)),
                  Effect.andThen(Deferred.await(gate)),
                  Effect.andThen(fs.readFileString(path, encoding)),
                )
              : fs.readFileString(path, encoding),
        }),
      );
      yield* model.observe([runFacts({ id: "r1", task: "t1", dir: `${dir}/runs/r1` })]);

      const first = yield* Effect.forkChild(model.reading.readFileString(file));
      yield* Deferred.await(reading);
      yield* model.invalidate(`${dir}/runs/r2/log.txt`);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(first);
      yield* model.reading.readFileString(file);

      expect(reads).toBe(1);
    }),
  ));

test("a Run's move a build took is not carried into the next build", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      const a = runFacts({ id: "a", task: "t1", dir: `${dir}/runs/a` });
      const b = runFacts({ id: "b", task: "t2", dir: `${dir}/runs/b` });
      yield* model.observe([a, b]);
      model.takeMoved();
      model.wrote(["a"]);
      const taken = model.takeMoved();
      yield* model.observe([{ ...a, state: "succeeded" }, b], taken.names);
      expect([...taken.names]).toEqual(["run:a"]);
      model.wrote(["b"]);
      expect([...model.takeMoved().names]).toEqual(["run:b"]);
    }),
  ));

test("observing the named Runs alone keeps the others and forgets one no longer Live", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      const a = runFacts({ id: "a", task: "t1", dir: `${dir}/runs/a` });
      const b = runFacts({ id: "b", task: "t2", dir: `${dir}/runs/b` });
      const c = runFacts({ id: "c", task: "t3", dir: `${dir}/runs/c` });
      expect(model.liveOrder()).toEqual([]);
      yield* model.observe([a, b]);
      expect(model.liveOrder()).toEqual(["a", "b"]);
      const into = new Set<string>();
      yield* model.observeNamed(["b", "c"], [c], into);
      expect(model.liveOrder()).toEqual(["a", "c"]);
      expect(model.factsOf("b")).toBeUndefined();
      expect(model.indexes().byTask.has("t2")).toBe(false);
      expect(Arr.map(model.liveRuns(), (run) => run.id).sort()).toEqual(["a", "c"]);
      expect([...into].sort()).toEqual(["run:c"]);
      yield* model.observeNamed(["a"], [], new Set());
      expect(model.liveOrder()).toEqual(["c"]);
    }),
  ));

test("a door holds the Runs a listing adds and lets go of the ones it says are gone", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      model.held(["a", "b"], []);
      expect([model.holds("a"), model.holds("b"), model.holds("c")]).toEqual([true, true, false]);
      model.held(["c"], ["a"]);
      expect([model.holds("a"), model.holds("b"), model.holds("c")]).toEqual([false, true, true]);
    }),
  ));

test("revisions grow within an epoch, per Run, and a Task's is the highest of its Runs'", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      const a = runFacts({ id: "a", task: "t1", dir: `${dir}/runs/a` });
      const b = runFacts({ id: "b", task: "t1", dir: `${dir}/runs/b` });
      const c = runFacts({ id: "c", task: "t2", dir: `${dir}/runs/c` });
      yield* model.observe([a, b, c]);
      const seqOf = (run: string) => model.revision(run).seq;
      const first = { a: seqOf("a"), b: seqOf("b"), c: seqOf("c") };
      expect(model.revision("a").epoch).toBe(model.epoch);

      yield* model.invalidate(`${dir}/runs/a/log.txt`);
      expect(seqOf("a")).toBeGreaterThan(first.a);
      expect([seqOf("b"), seqOf("c")]).toEqual([first.b, first.c]);

      const afterA = seqOf("a");
      yield* model.observe([a, { ...b, state: "succeeded" }, c]);
      expect(seqOf("b")).toBeGreaterThan(afterA);
      expect([seqOf("a"), seqOf("c")]).toEqual([afterA, first.c]);

      const settled = { a: seqOf("a"), b: seqOf("b"), c: seqOf("c") };
      yield* model.observe([a, { ...b, state: "succeeded" }, c]);
      expect({ a: seqOf("a"), b: seqOf("b"), c: seqOf("c") }).toEqual(settled);

      const [stamped] = model.stamp([card()]);
      expect(stamped!.revision).toEqual({
        epoch: model.epoch,
        seq: Math.max(settled.a, settled.b),
      });
      const [moved] = model.stamp([card({ sentence: "Quiet for 6 minutes." })]);
      expect(moved!.revision!.seq).toBeGreaterThan(stamped!.revision!.seq);
      expect(seqOf("c")).toBe(first.c);

      const restarted = yield* makeRunModel(dir, "installation");
      expect(restarted.epoch).not.toBe(model.epoch);
      expect(Str.startsWith("installation")(restarted.epoch)).toBe(true);
    }),
  ));

test("a record that moves while its Runs do not moves its Run, under any of its keys", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      yield* model.observe([runFacts({ id: "r1", task: "t1", dir: `${dir}/runs/r1` })]);
      const tailed = "r1 with its tail";
      const before = model.stampRecord(tailed, "r1", ["r1"], "merge request open");
      const after = model.stampRecord(tailed, "r1", ["r1"], "merge request merged");
      expect(after.seq).toBeGreaterThan(before.seq);
      expect(model.revision("r1").seq).toBe(after.seq);
      const untailed = "r1 without its tail";
      expect(model.stampRecord(untailed, "r1", ["r1"], "merge request merged").seq).toBe(after.seq);
    }),
  ));

test("the model indexes Runs by Task, parent, requester and plan", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const model = yield* makeRunModel(dir, "installation");
      const machine = { installation: "installation", name: "vm" };
      yield* model.observe([
        runFacts({ id: "plan", task: "t1" }),
        runFacts({
          id: "build",
          task: "t1",
          parent: "plan",
          settled: {
            inputs: { plan: "/state/runs/plan/plan" },
            strategies: { plan: "plan-dir" },
            sources: {},
          },
        }),
        runFacts({ id: "asked", task: "t2", requestedBy: { machine, run: "plan", agent: "a" } }),
      ]);
      const { byTask, byParent, byRequester, byPlan } = model.indexes();
      expect(byTask.get("t1")).toEqual(new Set(["plan", "build"]));
      expect(byParent.get("plan")).toEqual(new Set(["build"]));
      expect(byRequester.get("plan")).toEqual(new Set(["asked"]));
      expect(byPlan.get("/state/runs/plan/plan")).toEqual(new Set(["build"]));

      yield* model.observe([runFacts({ id: "plan", task: "t1" })]);
      expect(model.indexes().byTask.get("t1")).toEqual(new Set(["plan"]));
      expect(model.indexes().byParent.get("plan")).toBeUndefined();
    }),
  ));

test("a board item with its revision decodes with the item schema as it was before it", () =>
  runEffect(
    Effect.gen(function* () {
      const before = Schema.Struct(Struct.omit(TaskView.fields, ["revision"]));
      const item = card();
      const revised = { ...item, revision: { epoch: "installation.start", seq: 7 } };
      expect(yield* Schema.decodeEffect(before)(revised)).toEqual(item);
      expect(yield* Schema.decodeEffect(TaskView)(item)).toEqual(item);
      expect(yield* Schema.decodeEffect(TaskView)(revised)).toEqual(revised);
    }),
  ));

test("two models of one state directory number their Runs as one, each told what the other moved", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const run = yield* madeRun(dir, { id: "r1", created: "2026-10-30T09:00:00Z" });
      const log = `${run.dir}/log.txt`;
      yield* fs.writeFileString(log, "one\n");
      const counter = new Int32Array(new SharedArrayBuffer(4));
      const told: Array<Effect.Effect<void>> = [];
      let reader: Effect.Success<ReturnType<typeof makeRunModel>> | undefined;
      const writer = yield* makeRunModel(dir, "installation", {
        counter,
        epoch: "shared",
        touched: (id, seq, facts) =>
          void told.push(Effect.sync(() => reader!.heard(id, seq, facts))),
        invalidated: (path) => void told.push(Effect.suspend(() => reader!.forget(path))),
        disabled: () => {},
      });
      reader = yield* makeRunModel(dir, "installation", {
        counter,
        epoch: "shared",
        touched: (id, seq, facts) =>
          void told.push(Effect.sync(() => writer.heard(id, seq, facts))),
        invalidated: () => {},
        disabled: () => {},
      });
      const deliver = Effect.suspend(() => Effect.all(told.splice(0), { discard: true }));
      yield* writer.observe([run]);
      expect(yield* reader.reading.readFileString(log)).toBe("one\n");

      yield* writer.writing.writeFileString(log, "two\n");
      yield* deliver;
      expect(reader.revision("r1")).toEqual(writer.revision("r1"));
      expect(reader.revision("r1").seq).toBeGreaterThan(0);
      expect(reader.factsAt("r1")).toBe(writer.factsAt("r1"));
      expect(yield* reader.reading.readFileString(log)).toBe("two\n");

      reader.stampRecord("key", "r1", ["r1"], "first");
      const moved = reader.stampRecord("key", "r1", ["r1"], "second");
      yield* deliver;
      expect(writer.revision("r1")).toEqual(moved);
      expect(moved.epoch).toBe("shared");
    }).pipe(Effect.scoped),
  ));

test("a History Run's finish a client was shown is not stale once a Live Run left", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const counter = new Int32Array(new SharedArrayBuffer(4));
      const told: Array<Effect.Effect<void>> = [];
      let engine: Effect.Success<ReturnType<typeof makeRunModel>> | undefined;
      const door = yield* makeRunModel(dir, "installation", {
        counter,
        epoch: "shared",
        touched: (id, seq, facts) =>
          void told.push(Effect.sync(() => engine!.heard(id, seq, facts))),
        invalidated: () => {},
        disabled: () => {},
      });
      engine = yield* makeRunModel(dir, "installation", {
        counter,
        epoch: "shared",
        touched: (id, seq, facts) => void told.push(Effect.sync(() => door.heard(id, seq, facts))),
        invalidated: () => {},
        disabled: () => {},
      });
      const deliver = Effect.suspend(() => Effect.all(told.splice(0), { discard: true }));
      const rendered = () => {
        engine.finishedAt("history", "wrap", door.finishedAt("history", "wrap"));
        return door.stampRecord("history-record", "history", ["history"], "wrap done");
      };
      yield* engine.observe([runFacts({ id: "live", task: "t1", dir: `${dir}/runs/live` })]);
      door.held(["live"], []);
      const shown = rendered();
      yield* deliver;

      yield* engine.observeNamed(["live"], [], new Set());
      door.gone(["live"]);
      door.held([], ["live"]);
      rendered();
      yield* deliver;

      expect(
        engine.finishedAt("history", "wrap", engine.revision("history").seq),
      ).toBeLessThanOrEqual(shown.seq);
    }),
  ));

test("only a Run's files or its row move what its facts were read at; a card or a record moving it does not", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-run-model-" });
      const run = yield* madeRun(dir, { id: "b", created: "2026-10-30T09:00:00Z" });
      const model = yield* makeRunModel(dir, "installation");
      yield* model.observe([run]);
      const read = model.factsAt("b");

      model.stamp([card({ sentence: "Working." })]);
      model.stamp([card({ sentence: "Still working." })]);
      model.stampRecord("key", "b", ["b"], "first");
      model.stampRecord("key", "b", ["b"], "second");
      expect(model.revision("b").seq).toBeGreaterThan(read);
      expect(model.factsAt("b")).toBe(read);

      yield* model.writing.writeFileString(`${run.dir}/log.txt`, "moved\n");
      expect(model.factsAt("b")).toBeGreaterThan(read);
      const written = model.factsAt("b");
      model.wrote(["b"]);
      expect(model.factsAt("b")).toBeGreaterThan(written);
    }).pipe(Effect.scoped),
  ));
