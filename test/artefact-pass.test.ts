import { expect, test } from "bun:test";
import { Clock, Context, Deferred, Effect, Fiber, FileSystem, Layer, Option, Order } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { Artefacts, ObservationFailed, ProviderReaders } from "../src/artefacts";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { madeRun, recordsAt } from "./support/records";

test("a pass lists only the Runs whose discovery is due, and still finds a new file within the delay", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const fs = yield* FileSystem.FileSystem;
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const runs = [
        yield* madeRun(rig.stateDir, { id: "run-a" }),
        yield* madeRun(rig.stateDir, { id: "run-b" }),
      ];
      yield* fs.writeFileString(`${runs[0]!.evidence}/a.md`, "# a\n");
      const clock = yield* TestClock.make();
      let lists = 0;
      const counting: Statement.Transformer = (self) =>
        Effect.sync(() => {
          if (Str.startsWith("SELECT data FROM collie_artefacts WHERE run =")(self.compile()[0])) {
            lists++;
          }
          return self;
        });
      const pass = () => {
        lists = 0;
        return catalogue
          .pass(runs)
          .pipe(
            Effect.provideService(Clock.Clock, clock),
            Effect.provideService(Statement.CurrentTransformer, counting),
            Effect.andThen(Effect.sync(() => lists)),
          );
      };
      yield* pass();
      expect(yield* pass()).toBe(0);
      yield* fs.writeFileString(`${runs[1]!.evidence}/b.md`, "# b\n");
      yield* clock.adjust("29 seconds");
      expect(yield* pass()).toBe(0);
      yield* clock.adjust("1 second");
      expect(yield* pass()).toBeGreaterThan(0);
      const found = yield* catalogue
        .cached(runs[1]!)
        .pipe(Effect.provideService(Clock.Clock, clock));
      expect(Arr.map(found.items, (item) => item.ref)).toEqual(["evidence:b.md"]);
    }),
  ));

const actor = { origin: "cli", requestId: "r" } as const;

test("a source registered while discovery backs off is refreshed within its delay", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const fs = yield* FileSystem.FileSystem;
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const run = yield* madeRun(rig.stateDir, { id: "run-backoff" });
      const blocked = `${run.evidence}/blocked.md`;
      yield* fs.writeFileString(blocked, "# Stalled discovery");
      const entered = yield* Deferred.make<void>();
      const stalling = {
        ...fs,
        readFile: (file: string) =>
          file === blocked
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : fs.readFile(file),
      };
      const clock = yield* TestClock.make();
      yield* clock.setTime(100_000);
      yield* Effect.gen(function* () {
        const pass = yield* catalogue
          .pass([run])
          .pipe(Effect.provideService(FileSystem.FileSystem, stalling), Effect.forkScoped);
        yield* Deferred.await(entered);
        yield* clock.adjust(5001);
        yield* Fiber.join(pass);
        const path = `${rig.stateDir}/tracked.txt`;
        yield* fs.writeFileString(path, "first");
        const { item } = yield* catalogue.register(run, "inst", { path }, "tracked", actor);
        yield* fs.writeFileString(path, "second");
        yield* clock.adjust(30_000);
        yield* catalogue.pass([run]).pipe(Effect.provideService(FileSystem.FileSystem, stalling));
        const now = Arr.findFirst(yield* catalogue.list(run.id), (one) => one.id === item.id);
        expect(Option.getOrThrow(now).revision).toBe(2);
      }).pipe(Effect.provideService(Clock.Clock, clock));
    }),
  ));

test("a pass refreshes a source no earlier than its latest recorded observation allows", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const run = yield* madeRun(rig.stateDir, { id: "run-observed" });
      const clock = yield* TestClock.make();
      yield* clock.setTime(100_000);
      let reads = 0;
      const readers = new Map([
        [
          "acme",
          () =>
            Effect.sync(() => reads++).pipe(
              Effect.andThen(
                Effect.fail(new ObservationFailed({ state: "denied", reason: "No access" })),
              ),
            ),
        ],
      ]);
      yield* Effect.gen(function* () {
        yield* catalogue.register(
          run,
          "inst",
          { provider: { name: "acme", resource: "private" } },
          "register",
          actor,
        );
        yield* clock.adjust(10_000);
        yield* catalogue.pass([run]);
        yield* clock.adjust(15_000);
        yield* catalogue.reconcile(run);
        expect(reads).toBe(1);
        yield* clock.adjust(5000);
        yield* catalogue.pass([run]);
        expect(reads).toBe(1);
        yield* clock.adjust(25_000);
        yield* catalogue.pass([run]);
        expect(reads).toBe(2);
      }).pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(ProviderReaders, readers),
      );
    }),
  ));

const listsOf = (run: string) => {
  let lists = 0;
  const counting: Statement.Transformer = (self) =>
    Effect.sync(() => {
      const [text, params] = self.compile();
      if (
        Str.startsWith("SELECT data FROM collie_artefacts WHERE run =")(text) &&
        params[0] === run
      ) {
        lists++;
      }
      return self;
    });
  return { counting, lists: () => lists };
};

test("a write to a warm Run's catalogue does not make the next pass list it", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const fs = yield* FileSystem.FileSystem;
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const run = yield* madeRun(rig.stateDir, { id: "run-warm" });
      const clock = yield* TestClock.make();
      const counted = listsOf(run.id);
      yield* Effect.gen(function* () {
        yield* catalogue.pass([run]);
        const path = `${rig.stateDir}/snapshot.txt`;
        yield* fs.writeFileString(path, "kept");
        yield* catalogue.register(run, "inst", { path, snapshot: true }, "snapshot", actor);
        const before = counted.lists();
        yield* catalogue
          .pass([run])
          .pipe(Effect.provideService(Statement.CurrentTransformer, counted.counting));
        expect(counted.lists() - before).toBe(0);
      }).pipe(Effect.provideService(Clock.Clock, clock));
    }),
  ));

test("a pass refreshes no source early while listing another Run takes time", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const a = yield* madeRun(rig.stateDir, { id: "run-a" });
      const b = yield* madeRun(rig.stateDir, { id: "run-b" });
      const clock = yield* TestClock.make();
      yield* clock.setTime(100_000);
      let reads = 0;
      const readers = new Map([
        [
          "acme",
          () =>
            Effect.sync(() => reads++).pipe(
              Effect.andThen(
                Effect.fail(new ObservationFailed({ state: "denied", reason: "No access" })),
              ),
            ),
        ],
      ]);
      let slowed = false;
      const slowListingB: Statement.Transformer = (self) =>
        Effect.gen(function* () {
          const [text, params] = self.compile();
          if (
            !slowed &&
            Str.startsWith("SELECT data FROM collie_artefacts WHERE run =")(text) &&
            params[0] === b.id
          ) {
            slowed = true;
            yield* clock.adjust(2000);
          }
          return self;
        });
      yield* Effect.gen(function* () {
        yield* catalogue.register(
          a,
          "inst",
          { provider: { name: "acme", resource: "private" } },
          "register",
          actor,
        );
        yield* catalogue.pass([a]);
        yield* clock.adjust(15_000);
        yield* catalogue.reconcile(a);
        expect(reads).toBe(1);
        yield* clock.adjust(14_000);
        yield* catalogue
          .pass([a, b])
          .pipe(Effect.provideService(Statement.CurrentTransformer, slowListingB));
        expect({ slowed, reads }).toEqual({ slowed: true, reads: 1 });
      }).pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(ProviderReaders, readers),
      );
    }),
  ));

test("discovery writes nothing for a file still missing or still not a regular file", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const fs = yield* FileSystem.FileSystem;
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const sql = Context.get(built, SqlClient.SqlClient);
      const catalogue = Context.get(built, Artefacts);
      const run = yield* madeRun(rig.stateDir, { id: "run-gone" });
      const gone = `${run.evidence}/gone.md`;
      const odd = `${run.evidence}/odd.md`;
      yield* fs.writeFileString(gone, "# gone\n");
      yield* fs.writeFileString(odd, "# odd\n");
      const clock = yield* TestClock.make();
      const refresh = catalogue.reconcile(run).pipe(Effect.provideService(Clock.Clock, clock));
      const changes = sql<{ changes: number }>`SELECT total_changes() AS changes`.pipe(
        Effect.map((rows) => rows[0]?.changes ?? 0),
      );
      yield* refresh;
      yield* fs.remove(gone);
      yield* fs.remove(odd);
      yield* fs.makeDirectory(odd);
      yield* clock.adjust("1 minute");
      const marked = yield* refresh;
      expect(
        Arr.sort(
          Arr.map(marked.items, (item) => item.sourceAvailability),
          Order.String,
        ),
      ).toEqual(["missing", "unsupported"]);
      const before = yield* changes;
      yield* clock.adjust("1 minute");
      const again = yield* refresh;
      expect({ written: (yield* changes) - before, items: again.items }).toEqual({
        written: 0,
        items: marked.items,
      });
    }),
  ));

test("a timed-out discovery resumes past unchanged unavailable files it already checked", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const fs = yield* FileSystem.FileSystem;
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const run = yield* madeRun(rig.stateDir, { id: "run-resume" });
      const gone = `${run.evidence}/a.md`;
      const slow = `${run.evidence}/b.md`;
      yield* fs.writeFileString(gone, "# a\n");
      const clock = yield* TestClock.make();
      yield* Effect.gen(function* () {
        yield* catalogue.reconcile(run);
        yield* fs.remove(gone);
        yield* catalogue.reconcile(run);
        yield* fs.writeFileString(slow, "# b\n");
        yield* fs.writeFileString(`${run.evidence}/z.md`, "# z\n");
        const stalled = yield* Deferred.make<void>();
        const revisited = yield* Deferred.make<void>();
        let goneVisits = 0;
        let slowReads = 0;
        const stalling = {
          ...fs,
          realPath: (file: string) =>
            file === gone && ++goneVisits > 1
              ? Deferred.succeed(revisited, undefined).pipe(Effect.andThen(Effect.never))
              : fs.realPath(file),
          readFile: (file: string) =>
            file === slow && ++slowReads === 1
              ? Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.never))
              : fs.readFile(file),
        };
        const attempt = catalogue
          .reconcile(run)
          .pipe(
            Effect.timeoutOption("5 seconds"),
            Effect.provideService(FileSystem.FileSystem, stalling),
            Effect.forkScoped,
          );
        const first = yield* attempt;
        yield* Deferred.await(stalled);
        yield* clock.adjust(5001);
        yield* Fiber.join(first);
        const retry = yield* attempt;
        const outcome = yield* Effect.raceFirst(
          Fiber.join(retry).pipe(Effect.as("finished")),
          Deferred.await(revisited).pipe(Effect.as("revisited a.md")),
        );
        expect(outcome).toBe("finished");
        const found = yield* catalogue.list(run.id);
        expect(
          Arr.sort(
            Arr.map(found, (item) => item.ref),
            Order.String,
          ),
        ).toEqual(["evidence:a.md", "evidence:b.md", "evidence:z.md"]);
      }).pipe(Effect.provideService(Clock.Clock, clock));
    }),
  ));

test("a discovery timed out listing a later collection resumes past the entries it already checked", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const fs = yield* FileSystem.FileSystem;
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const run = yield* madeRun(rig.stateDir, { id: "run-listing" });
      const gone = `${run.evidence}/a.md`;
      const handoffs = `${run.dir}/handoffs`;
      yield* fs.writeFileString(gone, "# a\n");
      const clock = yield* TestClock.make();
      yield* Effect.gen(function* () {
        yield* catalogue.reconcile(run);
        yield* fs.remove(gone);
        yield* catalogue.reconcile(run);
        yield* fs.makeDirectory(handoffs, { recursive: true });
        yield* fs.writeFileString(`${handoffs}/z.md`, "# z\n");
        const stalled = yield* Deferred.make<void>();
        const revisited = yield* Deferred.make<void>();
        let goneVisits = 0;
        let listings = 0;
        const stalling = {
          ...fs,
          realPath: (file: string) =>
            file === gone && ++goneVisits > 1
              ? Deferred.succeed(revisited, undefined).pipe(Effect.andThen(Effect.never))
              : fs.realPath(file),
          readDirectory: (dir: string, options?: { readonly recursive?: boolean }) =>
            dir === handoffs && ++listings === 1
              ? Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.never))
              : fs.readDirectory(dir, options),
        };
        const attempt = catalogue
          .reconcile(run)
          .pipe(
            Effect.timeoutOption("5 seconds"),
            Effect.provideService(FileSystem.FileSystem, stalling),
            Effect.forkScoped,
          );
        const first = yield* attempt;
        yield* Deferred.await(stalled);
        yield* clock.adjust(5001);
        yield* Fiber.join(first);
        const retry = yield* attempt;
        const outcome = yield* Effect.raceFirst(
          Fiber.join(retry).pipe(Effect.as("finished")),
          Deferred.await(revisited).pipe(Effect.as("revisited a.md")),
        );
        expect(outcome).toBe("finished");
        const found = yield* catalogue.list(run.id);
        expect(
          Arr.sort(
            Arr.map(found, (item) => item.ref),
            Order.String,
          ),
        ).toEqual(["evidence:a.md", "handoff:z.md"]);
      }).pipe(Effect.provideService(Clock.Clock, clock));
    }),
  ));
