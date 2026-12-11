import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Order,
  Schema,
  flow,
} from "effect";
import { TestClock } from "effect/testing";
import * as PlatformError from "effect/PlatformError";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { SqlClient, Statement } from "effect/sql";
import { costsTaken, countsIn } from "../src/costs";
import { epochMs } from "../src/time";
import { Store, migrate, migrations } from "../src/store";
import { StoreWrites } from "../src/store-writes";
import { Artefacts, artefactsLayer, projectOwner } from "../src/artefacts";
import { SLOTS_PER_MS, ownerOf } from "../src/artefact-model";
import { hostDatabase } from "../src/records";
import * as SqliteMigrator from "@effect/sql-sqlite-bun/SqliteMigrator";
import * as Migrator from "effect/sql/Migrator";
import * as Rec from "effect/Record";
import type { ArtefactMatches, ArtefactSearch } from "../src/artefact-model";
import { Away, runOwner, searchFlock } from "../src/artefact-search";
import type { SearchSource } from "../src/artefact-search";
import { connect } from "../src/host";
import { searchDoorOn } from "../desktop/src/bun/machine";
import { removeTask, writeTask } from "../src/task";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { issued, madeRun, recordsAt } from "./support/records";
import { collie, proves } from "./support/world";
import { watching } from "./support/watching";

let rig: Rig;
beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
    }),
  ),
);
afterEach(() => runEffect(rig.close()));

const actor = { origin: "agent", requestId: "r" } as const;

test("a Project search leaves out a removed artefact in one statement", () =>
  runEffect(
    Effect.gen(function* () {
      const catalogue = yield* Artefacts;
      const payments = projectOwner(rig.stateDir, "project-pay");
      const link = (title: string) =>
        catalogue.register(
          payments,
          "inst",
          { url: `https://example.com/${title}`, title },
          title,
          actor,
        );
      const kept = yield* link("runbook");
      const gone = yield* link("old-plan");
      yield* catalogue.mark(payments.id, gone.item.id, {
        at: "2026-12-10T10:00:00.000Z",
        by: "mk",
      });
      const found = yield* issued(catalogue.search({ project: payments.id }));
      expect(Arr.map(found.value.items, (item) => item.id)).toEqual([kept.item.id]);
      expect(found.statements).toBe(1);
      const written = yield* issued(catalogue.search({ project: payments.id, written: true }));
      expect(Arr.map(written.value.items, (item) => item.id)).toEqual([kept.item.id]);
      expect(written.statements).toBe(1);
    }),
  ));

test("an artefact removed before the upgrade is kept out of a Project search once the store is migrated", () =>
  runEffect(
    Effect.gen(function* () {
      const elsewhere = `${rig.stateDir}/written`;
      yield* (yield* FileSystem.FileSystem).makeDirectory(elsewhere);
      const source = yield* Layer.build(recordsAt(elsewhere));
      const catalogue = Context.get(source, Artefacts);
      const payments = projectOwner(rig.stateDir, "project-pay");
      const link = (title: string) =>
        catalogue.register(
          payments,
          "inst",
          { url: `https://example.com/${title}`, title },
          title,
          actor,
        );
      const kept = yield* link("runbook");
      const gone = yield* link("old-plan");
      yield* catalogue.mark(payments.id, gone.item.id, {
        at: "2026-12-10T10:00:00.000Z",
        by: "mk",
      });
      const rows = yield* Context.get(source, SqlClient.SqlClient)<{
        readonly run: string;
        readonly id: string;
        readonly origin: string;
        readonly data: string;
      }>`SELECT run, id, origin, data FROM collie_artefacts`;
      const none = Effect.void;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Layer.build(Layer.orDie(hostDatabase(rig.stateDir)));
          yield* Effect.gen(function* () {
            yield* SqliteMigrator.run({
              loader: Migrator.fromRecord(
                Rec.filter(
                  migrations({
                    ledgers: none,
                    tasks: none,
                    registers: none,
                    proposals: none,
                    launches: none,
                    reports: none,
                    runRecords: none,
                    mrStates: none,
                  }),
                  (_, id) => Number.parseInt(id, 10) <= 53,
                ),
              ),
              table: "collie_migrations",
            });
            const sql = yield* SqlClient.SqlClient;
            for (const row of rows) {
              yield* sql`INSERT INTO collie_artefacts (run, id, origin, data) VALUES (${row.run}, ${row.id}, ${row.origin}, ${row.data})`;
            }
          }).pipe(Effect.orDie, Effect.provideContext(database));
        }),
      );

      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const sql = Context.get(built, SqlClient.SqlClient);
      const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(collie_artefacts)`;
      expect(Arr.map(columns, (column) => column.name)).toContain("removed_at");
      expect(
        yield* sql<{
          readonly id: string;
          readonly removed_at: string | null;
        }>`SELECT id, removed_at FROM collie_artefacts ORDER BY removed_at IS NULL`,
      ).toEqual([
        { id: gone.item.id, removed_at: "2026-12-10T10:00:00.000Z" },
        { id: kept.item.id, removed_at: null },
      ]);
      const upgraded = Context.get(built, Artefacts);
      const found = yield* upgraded.search({ project: payments.id });
      expect(Arr.map(found.items, (item) => item.id)).toEqual([kept.item.id]);
    }),
  ));

test("an unreadable collection leaves another Run's material found", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const catalogue = yield* Artefacts;
      const first = yield* madeRun(rig.stateDir, { id: "a" });
      const second = yield* madeRun(rig.stateDir, { id: "b" });
      yield* fs.writeFileString(`${second.evidence}/proof.txt`, "retained proof");
      yield* catalogue.pass([first, second]).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readDirectory: (path, options) =>
            path === `${first.dir}/attachments`
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readDirectory",
                  }),
                )
              : fs.readDirectory(path, options),
        }),
      );
      const page = yield* catalogue.search({});
      expect(Arr.map(page.items, (item) => item.title)).toEqual(["proof.txt"]);
    }),
  ));

test("interruption during a source read retries that source after restart without losing earlier ids or receipts", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const notified: Array<string> = [];
      const hostOn = Layer.build(recordsAt(rig.stateDir)).pipe(
        Effect.map((built) => Context.get(built, Artefacts)),
        Effect.provideService(StoreWrites, (runs) => notified.push(...runs)),
      );
      const catalogue = yield* hostOn;
      const run = yield* madeRun(rig.stateDir);
      yield* fs.makeDirectory(`${run.dir}/handoffs`);
      yield* fs.writeFileString(`${run.dir}/handoffs/a.md`, "first");
      const blocked = `${run.dir}/handoffs/b.md`;
      yield* fs.writeFileString(blocked, "second");
      const entered = yield* Deferred.make<void>();
      const indexing = yield* catalogue.pass([run]).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFile: (path: string) =>
            path === blocked
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
              : fs.readFile(path),
        }),
        Effect.forkScoped,
      );
      yield* Deferred.await(entered);
      expect(notified).toContain(run.id);
      const first = (yield* catalogue.list(run.id))[0]!;
      yield* Fiber.interrupt(indexing);
      yield* catalogue.seen(run.id, first.id, 1, "seen-before-restart", actor);
      const restarted = yield* hostOn;
      yield* restarted.pass([run]);
      const page = yield* restarted.search({});
      expect(Arr.map(page.items, (item) => item.title).sort()).toEqual(["a.md", "b.md"]);
      expect(
        Option.getOrUndefined(Arr.findFirst(page.items, (item) => item.id === first.id)),
      ).toMatchObject({ ref: "handoff:a.md", seen: { revision: 1 } });
    }),
  ));

test("search filters by name, description, URL, path, Run, kind, role and unseen, pages stably, and resumes historical indexing after a restart", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const hostOn = Layer.build(recordsAt(rig.stateDir)).pipe(
        Effect.map((built) => Context.get(built, Artefacts)),
      );
      const catalogue = yield* hostOn;
      const old = yield* madeRun(rig.stateDir, { id: "r-old" });
      const newer = yield* madeRun(rig.stateDir, { id: "r-new" });
      yield* fs.makeDirectory(`${old.dir}/attachments`, { recursive: true });
      yield* fs.makeDirectory(`${old.dir}/handoffs`, { recursive: true });
      yield* fs.writeFileString(`${old.dir}/attachments/design-brief.md`, "# Brief\n");
      for (const n of Arr.range(0, 9)) {
        yield* fs.writeFileString(`${old.dir}/handoffs/h${n}.txt`, `handoff ${n}\n`);
      }
      yield* fs.writeFileString(`${newer.evidence}/report.txt`, "evidence\n");
      yield* fs.makeDirectory(`${rig.stateDir}/outside`, { recursive: true });
      yield* fs.writeFileString(`${rig.stateDir}/outside/data.csv`, "a,b\n");
      const link = yield* catalogue.register(
        newer,
        "inst",
        {
          url: "https://example.com/dash",
          title: "Dashboard",
          description: "Quarterly numbers",
        },
        "link",
        actor,
      );
      const dataset = yield* catalogue.register(
        newer,
        "inst",
        {
          path: `${rig.stateDir}/outside/data.csv`,
          kind: "dataset",
          title: "Æble.csv",
        },
        "data",
        actor,
      );
      yield* catalogue.pass([old, newer]);
      const halfway = yield* catalogue.search({});
      expect(Arr.filter(halfway.items, (item) => item.run === "r-old")).toHaveLength(8);
      const brief = Arr.findFirst(halfway.items, (item) => item.title === "design-brief.md");
      expect(brief._tag).toBe("Some");
      const briefItem = brief._tag === "Some" ? brief.value : undefined;
      yield* catalogue.seen("r-old", briefItem!.id, 1, "seen-brief", actor);

      const restarted = yield* hostOn;
      yield* restarted.pass([old, newer]);
      const whole = yield* restarted.search({});
      expect(whole.items).toHaveLength(14);
      const again = Arr.findFirst(whole.items, (item) => item.id === briefItem!.id);
      expect(again._tag === "Some" && again.value).toMatchObject({
        title: "design-brief.md",
        seen: { revision: 1 },
        updated: { provenance: "filesystem-mtime" },
      });
      for (const before of halfway.items) {
        expect(Arr.some(whole.items, (item) => item.id === before.id)).toBe(true);
      }

      const titles = (matches: ArtefactMatches) => Arr.map(matches.items, (item) => item.title);
      expect(titles(yield* restarted.search({ query: "BRIEF" }))).toEqual(["design-brief.md"]);
      expect(titles(yield* restarted.search({ query: "quarterly" }))).toEqual(["Dashboard"]);
      expect(titles(yield* restarted.search({ query: "example.com/dash" }))).toEqual(["Dashboard"]);
      expect(titles(yield* restarted.search({ query: "outside/data" }))).toEqual(["Æble.csv"]);
      expect(titles(yield* restarted.search({ kind: "dataset" }))).toEqual(["Æble.csv"]);
      expect(titles(yield* restarted.search({ query: "Æble" }))).toEqual(["Æble.csv"]);
      expect(titles(yield* restarted.search({ role: "evidence" }))).toEqual(["report.txt"]);
      expect(
        Arr.map((yield* restarted.search({ run: "r-new" })).items, (item) => item.id).sort(),
      ).toEqual(
        Arr.map(
          Arr.filter(whole.items, (item) => item.run === "r-new"),
          (item) => item.id,
        ).sort(),
      );
      expect((yield* restarted.search({ run: "r-new" })).items).toHaveLength(3);
      const unseen = yield* restarted.search({ unseen: true });
      expect(unseen.items).toHaveLength(13);
      expect(Arr.some(unseen.items, (item) => item.id === briefItem!.id)).toBe(false);
      expect(link.item.kind).toBe("link");
      expect(dataset.item.kind).toBe("dataset");
      const clock = yield* TestClock.make();
      yield* clock.setTime(epochMs(dataset.item.observedAt) + 31_000);
      const stale = yield* restarted.search({ kind: "dataset" }).pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFile: () => Effect.die("search read file bytes"),
        }),
      );
      expect(stale.items[0]).toMatchObject({
        id: dataset.item.id,
        stale: true,
        pending: false,
      });

      const paged: Array<string> = [];
      let after: ArtefactSearch["after"] = undefined;
      for (;;) {
        const page: ArtefactMatches = yield* restarted.search({
          limit: 4,
          after,
        });
        expect(page.items.length).toBeLessThanOrEqual(4);
        paged.push(...Arr.map(page.items, (item) => item.id));
        if (!page.more) {
          break;
        }
        const last = page.items.at(-1)!;
        after = { detectedAt: last.detectedAt, run: ownerOf(last), id: last.id };
      }
      expect(paged).toEqual(Arr.map(whole.items, (item) => item.id));
      expect(new Set(paged).size).toBe(14);
    }),
  ));

const found = (installation: string, run: string, id: string, detectedAt: string) => ({
  id,
  run,
  kind: "file",
  role: "deliverable",
  title: `${id}.md`,
  ref: `registered:/${id}`,
  source: `/${id}`,
  mediaType: "text/markdown",
  size: 1,
  revision: 1,
  digest: id,
  registeredAt: detectedAt,
  observedAt: detectedAt,
  detectedAt,
  seen: null,
  sourceAvailability: "available",
  retainedAvailability: "available",
  reason: null,
  installation,
});

const hostOf = (
  installation: string,
  items: ReadonlyArray<ArtefactMatches["items"][number]>,
  runs: ReadonlyArray<string>,
  asked: Array<ArtefactSearch>,
) => ({
  installation,
  has: (run: string) => Effect.succeed(runs.includes(run)),
  search: (query: ArtefactSearch) =>
    Effect.sync(() => {
      asked.push(query);
      const ordered = Arr.filter(
        [...items].sort(
          (a, b) =>
            Str.localeCompare(a.detectedAt)(b.detectedAt) ||
            Str.localeCompare(ownerOf(b))(ownerOf(a)) ||
            Str.localeCompare(b.id)(a.id),
        ),
        (item) =>
          (query.run === undefined || item.run === query.run) &&
          (query.after === undefined ||
            item.detectedAt < query.after.detectedAt ||
            (item.detectedAt === query.after.detectedAt &&
              (ownerOf(item) > query.after.run ||
                (item.run === query.after.run && item.id > query.after.id)))),
      );
      const limit = query.limit ?? 50;
      return {
        items: ordered.slice(0, limit),
        more: ordered.length > limit,
        coverage:
          query.run === undefined
            ? { runs: runs.length, indexed: runs.length }
            : {
                runs: runs.includes(query.run) ? 1 : 0,
                indexed: runs.includes(query.run) ? 1 : 0,
              },
      } satisfies ArtefactMatches;
    }),
});

test("the Flock's search keeps Machines' Runs apart, refuses an ambiguous bare id, counts one installation once, and names what it could not search", () =>
  runEffect(
    Effect.gen(function* () {
      const askedA: Array<ArtefactSearch> = [];
      const askedB: Array<ArtefactSearch> = [];
      const a = hostOf(
        "inst-a",
        [
          found("inst-a", "run-1", "a1", "2026-11-01T00:00:03.000Z"),
          found("inst-a", "run-1", "a2", "2026-11-01T00:00:01.000Z"),
          found("inst-a", "run-9", "a3", "2026-11-01T00:00:05.000Z"),
        ],
        ["run-1", "run-9"],
        askedA,
      );
      const b = hostOf(
        "inst-b",
        [
          found("inst-b", "run-1", "b1", "2026-11-01T00:00:04.000Z"),
          found("inst-b", "run-1", "b2", "2026-11-01T00:00:02.000Z"),
        ],
        ["run-1"],
        askedB,
      );
      const sources: Array<SearchSource<never>> = [
        { machine: "alpha", reach: Effect.succeed(a) },
        { machine: "beta", reach: Effect.succeed(b) },
        { machine: "alpha-over-ssh", reach: Effect.succeed(a) },
      ];

      const first = yield* searchFlock(sources, { limit: 2 });
      expect(Arr.map(first.items, (one) => [one.machine, one.item.id])).toEqual([
        ["alpha", "a3"],
        ["beta", "b1"],
      ]);
      expect(first.machines).toEqual([
        {
          installation: "inst-a",
          machine: "alpha",
          state: "searched",
          reason: null,
          runs: 2,
          indexed: 2,
        },
        {
          installation: "inst-b",
          machine: "beta",
          state: "searched",
          reason: null,
          runs: 1,
          indexed: 1,
        },
      ]);
      expect(first.complete).toBe(true);
      const rest: Array<string> = [];
      let cursor = first.next;
      while (cursor !== null) {
        const page = yield* searchFlock(sources, { limit: 2, cursor });
        expect(page.machines).toHaveLength(2);
        rest.push(...Arr.map(page.items, (one) => one.item.id));
        cursor = page.next;
      }
      expect(rest).toEqual(["a1", "b2", "a2"]);

      const ambiguous = yield* searchFlock(sources, { run: "run-1" }).pipe(Effect.flip);
      expect(ambiguous).toMatchObject({
        _tag: "AmbiguousRun",
        run: "run-1",
        candidates: [
          { installation: "inst-a", machine: "alpha" },
          { installation: "inst-b", machine: "beta" },
        ],
      });
      const byInstallation = yield* searchFlock(sources, {
        run: "inst-b:run-1",
      });
      expect(Arr.map(byInstallation.items, (one) => one.item.id)).toEqual(["b1", "b2"]);
      const byLabel = yield* searchFlock(sources, { run: "alpha:run-1" });
      expect(Arr.map(byLabel.items, (one) => one.item.id)).toEqual(["a1", "a2"]);
      const bare = yield* searchFlock(sources, { run: "run-9" });
      expect(Arr.map(bare.items, (one) => one.item.id)).toEqual(["a3"]);

      const renamed = yield* searchFlock(
        [
          { machine: "gamma", reach: Effect.succeed(a) },
          { machine: "beta", reach: Effect.succeed(b) },
        ],
        { run: "inst-a:run-1" },
      );
      expect(Arr.map(renamed.items, (one) => [one.installation, one.machine, one.item.id])).toEqual(
        [
          ["inst-a", "gamma", "a1"],
          ["inst-a", "gamma", "a2"],
        ],
      );

      const partial = yield* searchFlock(
        [
          { machine: "alpha", reach: Effect.succeed(a) },
          {
            machine: "beta",
            reach: Effect.fail(new Away({ state: "unreachable", reason: "connection refused" })),
          },
          {
            machine: "old",
            reach: Effect.succeed({
              installation: "inst-old",
              has: () => Effect.succeed(false),
              search: () =>
                Effect.fail(
                  new Away({
                    state: "unsupported",
                    reason: "Upgrade this Machine to search",
                  }),
                ),
            }),
          },
          {
            machine: "indexing",
            reach: Effect.succeed({
              installation: "inst-c",
              has: () => Effect.succeed(false),
              search: () =>
                Effect.succeed({
                  items: [],
                  more: false,
                  coverage: { runs: 3, indexed: 1 },
                }),
            }),
          },
        ],
        {},
      );
      expect(Arr.map(partial.items, (one) => one.item.id)).toEqual(["a3", "a1", "a2"]);
      expect(partial.complete).toBe(false);
      expect(partial.machines).toEqual([
        {
          installation: "inst-a",
          machine: "alpha",
          state: "searched",
          reason: null,
          runs: 2,
          indexed: 2,
        },
        {
          installation: null,
          machine: "beta",
          state: "unreachable",
          reason: "connection refused",
          runs: 0,
          indexed: 0,
        },
        {
          installation: "inst-old",
          machine: "old",
          state: "unsupported",
          reason: "Upgrade this Machine to search",
          runs: 0,
          indexed: 0,
        },
        {
          installation: "inst-c",
          machine: "indexing",
          state: "searched",
          reason: null,
          runs: 3,
          indexed: 1,
        },
      ]);
      expect(
        yield* searchFlock(sources, { cursor: "not a cursor" }).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "HostRefused",
      });
      expect(Arr.map([...askedA, ...askedB], (one) => one.written)).not.toContain(undefined);
    }),
  ));

test("a Task's earlier Run off the board, its active Run and a Run with no Task card are all found once reconciled", () =>
  proves(
    "collie-artefact-search-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* writeTask({
          id: "task-1",
          workspace: "w1",
          label: "project | Find material",
          cwd: world.project,
          created_at: "2026-10-01T09:00:00Z",
        }).pipe(Effect.provide(recordsAt(world.state)), Effect.orDie);
        const runIdOf = flow(
          Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String })),
          Effect.map(({ runId }) => runId),
          Effect.orDie,
        );
        for (const name of ["old", "active", "loose"]) {
          yield* fs.writeFileString(`${world.project}/${name}-findings.md`, `# ${name}\n`);
        }
        const attach = (name: string) => ["--attach", `${world.project}/${name}-findings.md`];
        const old = yield* runIdOf(
          (yield* collie(world, [
            "run",
            "start",
            "plain",
            "--task",
            "task-1",
            ...attach("old"),
            "--input",
            "note=old",
          ])).envelope.data,
        );
        yield* collie(world, ["run", "wait", old]);
        const active = yield* runIdOf(
          (yield* collie(world, [
            "run",
            "start",
            "asks",
            "--task",
            "task-1",
            ...attach("active"),
            "--input",
            "goal=now",
          ])).envelope.data,
        );
        const loose = yield* runIdOf(
          (yield* collie(world, [
            "run",
            "start",
            "plain",
            ...attach("loose"),
            "--input",
            "note=loose",
          ])).envelope.data,
        );
        yield* collie(world, ["run", "wait", loose]);
        const door = yield* connect(world.state).pipe(Effect.orDie);
        const looseTask = (yield* door.run({ runId: loose }).pipe(Effect.orDie))?.task;
        if (looseTask != null) {
          yield* removeTask(looseTask).pipe(Effect.provide(recordsAt(world.state)), Effect.orDie);
        }

        for (const runId of [old, active, loose]) {
          yield* door.artefacts({ runId, refresh: true }).pipe(Effect.orDie);
        }
        const searched = yield* door.artefactSearch({ query: "findings" }).pipe(Effect.orDie);
        const byRow = Order.mapInput(Order.String, (row: ReadonlyArray<string>) =>
          Arr.join(row, ","),
        );
        expect(
          Arr.sort(
            Arr.map(searched.items, (item) => [ownerOf(item), item.title]),
            byRow,
          ),
        ).toEqual(
          Arr.sort(
            [
              [old, "old-findings.md"],
              [active, "active-findings.md"],
              [loose, "loose-findings.md"],
            ],
            byRow,
          ),
        );

        const cli = yield* collie(world, ["artefacts", "--query", "findings"]);
        expect(cli.envelope.ok).toBe(true);
        expect(cli.envelope.data).toMatchObject({ complete: true, next: null });
        const listed = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            items: Schema.Array(
              Schema.Struct({
                installation: Schema.String,
                item: Schema.Struct({
                  run: Schema.String,
                  title: Schema.String,
                }),
              }),
            ),
          }),
        )(cli.envelope.data);
        const installation = Str.trim(yield* fs.readFileString(`${world.state}/installation`));
        expect(Arr.map(listed.items, (one) => one.installation)).toEqual([
          installation,
          installation,
          installation,
        ]);
      }),
    ["plain.workflow.ts", "asks.workflow.ts"],
  ));

test("a search that names a Run asks no Machine for it, and the owner lookup names the Machine it could not ask", () =>
  runEffect(
    Effect.gen(function* () {
      const lookedUp: Array<string> = [];
      const ok = hostOf("ok", [found("ok", "r", "a", "2026-01-01")], ["r"], []);
      const sources: Array<SearchSource<never>> = [
        {
          machine: "ok",
          reach: Effect.succeed({
            ...ok,
            has: (run: string) =>
              Effect.sync(() => lookedUp.push(run)).pipe(Effect.andThen(ok.has(run))),
          }),
        },
        {
          machine: "old",
          reach: Effect.succeed({
            installation: "old",
            has: (run: string) =>
              Effect.sync(() => lookedUp.push(run)).pipe(
                Effect.andThen(Effect.fail(new Away({ state: "unsupported", reason: "upgrade" }))),
              ),
            search: () =>
              Effect.succeed({
                items: [],
                more: false,
                coverage: { runs: 0, indexed: 0 },
              }),
          }),
        },
      ];
      const page = yield* searchFlock(sources, { run: "r" });
      expect(Arr.map(page.items, (one) => one.item.id)).toEqual(["a"]);
      expect(lookedUp).toEqual([]);

      expect(yield* runOwner(sources, "ok:r")).toEqual({
        machine: "ok",
        run: "r",
      });
      expect(yield* runOwner(sources, "r").pipe(Effect.flip)).toMatchObject({
        _tag: "HostRefused",
        reason: "Other Machines could not be checked; name the Run as ok:r",
      });
      expect(yield* runOwner(sources, "r-none").pipe(Effect.flip)).toMatchObject({
        _tag: "HostRefused",
        reason: "Run r-none was not found; old: upgrade",
      });
    }),
  ));

test("a bare Run id held on two Machines is refused even when only one has a match", () =>
  runEffect(
    Effect.gen(function* () {
      const sources: Array<SearchSource<never>> = [
        {
          machine: "a",
          reach: Effect.succeed(
            hostOf("inst-a", [found("inst-a", "r", "x", "2026-01-01")], ["r"], []),
          ),
        },
        {
          machine: "b",
          reach: Effect.succeed(hostOf("inst-b", [], ["r"], [])),
        },
      ];
      expect(
        yield* searchFlock(sources, { run: "r", query: "ledger" }).pipe(Effect.flip),
      ).toMatchObject({
        _tag: "AmbiguousRun",
        run: "r",
      });
      expect(
        Arr.map((yield* searchFlock(sources, { run: "inst-a:r" })).items, (one) => one.item.id),
      ).toEqual(["x"]);
    }),
  ));

const catalogueAt = (stateDir: string) =>
  Layer.build(recordsAt(stateDir)).pipe(Effect.map((built) => Context.get(built, Artefacts)));

test("an artefact written is found by a word in it, and not by a word it lacks", () =>
  runEffect(
    Effect.gen(function* () {
      const catalogue = yield* catalogueAt(rig.stateDir);
      const run = yield* madeRun(rig.stateDir, { id: "r-words" });
      yield* catalogue.register(
        run,
        "inst",
        {
          url: "https://example.com/q",
          title: "Dashboard",
          description: "Quarterly numbers",
        },
        "words",
        actor,
      );
      const titles = (query: string) =>
        catalogue
          .search({ query })
          .pipe(Effect.map((page) => Arr.map(page.items, (one) => one.title)));
      expect(yield* titles("numbers")).toEqual(["Dashboard"]);
      expect(yield* titles("quarter")).toEqual(["Dashboard"]);
      expect(yield* titles("weekly")).toEqual([]);
    }),
  ));

test("a search reads the rows of its matches and none of the other Runs' material", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* costsTaken(`${rig.root}/costs.counts`);
      const counts = countsIn(`${rig.root}/costs.counts`);
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      yield* Context.get(built, Store).admit({
        request: "req-7",
        run: "r-7",
        workflow: "proof",
        project: rig.root,
        input: {},
        provenance: {},
        options: {},
        generation: "proof-1",
        execution: "r-7",
        task: "task-7",
        parent: null,
      });
      for (const n of Arr.range(0, 29)) {
        const run = yield* madeRun(rig.stateDir, { id: `r-${n}` });
        yield* fs.writeFileString(`${run.evidence}/${n === 7 ? "zebra" : "plain"}-${n}.txt`, "x");
        yield* catalogue.reconcile(run);
      }
      const readBy = <A, E, R>(search: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const before = counts().rows_read;
          const answer = yield* search;
          return [answer, counts().rows_read - before] as const;
        });
      const [page, read] = yield* readBy(catalogue.search({ query: "zebra", written: true }));
      expect(Arr.map(page.items, (one) => one.run)).toEqual(["r-7"]);
      expect(read).toBeLessThanOrEqual(page.items.length + 1);
      const [none, readForNone] = yield* readBy(
        catalogue.search({ run: "r-7", query: "absent", written: true }),
      );
      expect(none).toMatchObject({
        items: [],
        coverage: { runs: 1, indexed: 1 },
      });
      expect(readForNone).toBeLessThanOrEqual(1);
      expect((yield* catalogue.search({ run: "r-nobody" })).coverage).toEqual({
        runs: 0,
        indexed: 0,
      });
    }),
  ));

test("a page visits no catalogue row beyond its own, whatever its filters", () =>
  runEffect(
    Effect.gen(function* () {
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const sql = Context.get(built, SqlClient.SqlClient);
      for (const n of Arr.range(0, 11)) {
        const run = yield* madeRun(rig.stateDir, { id: `r-${n}` });
        yield* catalogue.register(
          run,
          "inst",
          {
            url: `https://example.com/${n}`,
            title: n % 2 === 0 ? `Ledger ${n}` : `Notes ${n}`,
          },
          `kept-${n}`,
          actor,
        );
      }
      yield* sql`UPDATE collie_artefacts SET data = json_set(data, '$.detectedAt', printf('2026-01-01T00:00:%02d.000Z', CAST(substr(run, 3) AS INTEGER)))`;
      const kept = (yield* catalogue.search({
        query: "ledger",
        limit: 2,
        written: true,
      })).items;
      expect(kept).toHaveLength(2);
      yield* sql`DROP TRIGGER collie_artefact_words_update`;
      yield* sql`UPDATE collie_artefacts SET data = 'not json' WHERE NOT ((run = ${kept[0]!.run} AND id = ${kept[0]!.id}) OR (run = ${kept[1]!.run} AND id = ${kept[1]!.id}))`;

      const page = yield* catalogue.search({
        query: "ledger",
        limit: 1,
        written: true,
      });
      expect(Arr.map(page.items, (one) => one.title)).toEqual([kept[0]!.title]);
      expect(page.more).toBe(true);
      expect((yield* catalogue.search({ kind: "nothing", limit: 1, written: true })).items).toEqual(
        [],
      );
      expect(
        (yield* catalogue.search({
          run: "r-1",
          query: "ledger",
          written: true,
        })).items,
      ).toEqual([]);

      yield* sql`ALTER TABLE collie_artefacts RENAME TO collie_artefacts_kept`;
      yield* sql`CREATE VIEW collie_artefacts AS SELECT run, id, origin, json(data) AS data FROM collie_artefacts_kept`;
      const old = yield* catalogue.search({ query: "ledger", limit: 1 });
      expect(Arr.map(old.items, (one) => one.title)).toEqual([kept[0]!.title]);
      expect(old.more).toBe(true);
    }),
  ));

test("a page after an artefact refreshed or removed since still pages every match left in its millisecond", () =>
  runEffect(
    Effect.gen(function* () {
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const sql = Context.get(built, SqlClient.SqlClient);
      const run = yield* madeRun(rig.stateDir, { id: "r-same" });
      const ids: Record<string, string> = {};
      for (const title of ["First", "Second", "Third"]) {
        const { item } = yield* catalogue.register(
          run,
          "inst",
          { url: `https://example.com/${title}`, title },
          title,
          actor,
        );
        ids[title] = item.id;
        yield* sql`UPDATE collie_artefacts SET data = json_set(data, '$.detectedAt', '2026-01-01T00:00:00.000Z') WHERE run = ${run.id} AND id = ${item.id}`;
      }
      const after = (item: ArtefactMatches["items"][number]) => ({
        detectedAt: item.detectedAt,
        run: ownerOf(item),
        id: item.id,
      });
      const titles = (page: ArtefactMatches) => Arr.map(page.items, (one) => one.title);

      const first = yield* catalogue.search({ limit: 1, written: true });
      expect(titles(first)).toEqual(["Third"]);
      yield* sql`UPDATE collie_artefacts SET data = json_set(data, '$.detectedAt', '2026-01-02T00:00:00.000Z') WHERE run = ${run.id} AND id = ${ids.Third!}`;
      const second = yield* catalogue.search({
        limit: 1,
        after: after(first.items[0]!),
        written: true,
      });
      expect(titles(second)).toEqual(["Second"]);
      yield* sql`DELETE FROM collie_artefacts WHERE run = ${run.id} AND id = ${ids.Second!}`;
      const third = yield* catalogue.search({
        after: after(second.items[0]!),
        written: true,
      });
      expect(titles(third)).toEqual(["First"]);
    }),
  ));

test("a caller from before the index pages ties by Run and id, once each; a current one by write", () =>
  runEffect(
    Effect.gen(function* () {
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const sql = Context.get(built, SqlClient.SqlClient);
      for (const id of ["r-a", "r-b", "r-c"]) {
        const run = yield* madeRun(rig.stateDir, { id });
        yield* catalogue.register(
          run,
          "inst",
          { url: `https://example.com/${id}`, title: id },
          id,
          actor,
        );
      }
      yield* sql`UPDATE collie_artefacts SET data = json_set(data, '$.detectedAt', '2026-01-01T00:00:00.000Z')`;
      const runs = (page: ArtefactMatches) => Arr.map(page.items, (one) => one.run);
      const cursor = (page: ArtefactMatches) => {
        const last = page.items.at(-1)!;
        return { detectedAt: last.detectedAt, run: ownerOf(last), id: last.id };
      };

      const old = yield* catalogue.search({ limit: 2 });
      expect(runs(old)).toEqual(["r-a", "r-b"]);
      expect(runs(yield* catalogue.search({ limit: 2, after: cursor(old) }))).toEqual(["r-c"]);

      const current = yield* catalogue.search({ limit: 2, written: true });
      expect(runs(current)).toEqual(["r-c", "r-b"]);
      expect(
        runs(
          yield* catalogue.search({
            limit: 2,
            after: cursor(current),
            written: true,
          }),
        ),
      ).toEqual(["r-a"]);
    }),
  ));

test("a legacy-order continuation page bounds every words scan at its cursor's millisecond, so newer matches add it no work", () =>
  runEffect(
    Effect.gen(function* () {
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const sql = Context.get(built, SqlClient.SqlClient);
      const run = yield* madeRun(rig.stateDir, { id: "r-legacy" });
      const register = (title: string) =>
        catalogue.register(
          run,
          "inst",
          { url: `https://example.com/${title}`, title: `Ledger ${title}` },
          title,
          actor,
        );
      for (const title of ["a", "b", "c"]) {
        yield* register(title);
      }
      yield* sql`UPDATE collie_artefacts SET data = json_set(data, '$.detectedAt', '2026-01-01T00:00:00.000Z')`;
      const ordered = (yield* catalogue.search({ query: "ledger", limit: 3 })).items;
      const first = ordered[0]!;
      const after = {
        detectedAt: first.detectedAt,
        run: ownerOf(first),
        id: first.id,
      };
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const recording: Statement.Transformer = (self) =>
        Effect.sync(() => {
          const [text, params] = self.compile();
          if (Str.includes("MATCH")(text)) {
            statements.push([text, params]);
          }
          return self;
        });
      const page = () =>
        catalogue
          .search({ query: "ledger", limit: 1, after })
          .pipe(Effect.map((found) => Arr.map(found.items, (one) => one.title)));
      const before = yield* page().pipe(
        Effect.provideService(Statement.CurrentTransformer, recording),
      );
      expect(before).toEqual([ordered[1]!.title]);

      const [text, params] = statements[0]!;
      const program = yield* sql.unsafe<{
        opcode: string;
        p1: number;
        p2: number;
        p3: number;
        p4: unknown;
      }>(`EXPLAIN ${text}`, params);
      const valuesIn = (register: number): ReadonlyArray<unknown> =>
        Arr.flatMap(program, (op) =>
          op.p2 !== register
            ? []
            : op.opcode === "Variable"
              ? [params[op.p1 - 1]]
              : op.opcode === "Integer"
                ? [op.p1]
                : op.opcode === "Int64"
                  ? [op.p4]
                  : op.opcode === "SCopy" || op.opcode === "Copy"
                    ? valuesIn(op.p1)
                    : [],
        );
      const ceilings = Arr.flatMap(program, (op) => {
        if (op.opcode !== "VFilter") {
          return [];
        }
        const constraints = Arr.filter(Str.split("")(String(op.p4)), (c) => !/\d/.test(c));
        const at = constraints.indexOf("<");
        return [at === -1 ? [] : Arr.map(valuesIn(op.p3 + 2 + at), Number)];
      });
      const endOfCursorMs = (epochMs(first.detectedAt) + 1) * SLOTS_PER_MS;
      expect(ceilings.length).toBeGreaterThanOrEqual(2);
      expect(ceilings).toEqual(Arr.map(ceilings, () => [endOfCursorMs]));

      for (const n of Arr.range(0, 39)) {
        yield* register(`newer-${n}`);
      }
      expect(yield* page()).toEqual(before);
    }),
  ));

test("a phrase matches inside one field and never across two", () =>
  runEffect(
    Effect.gen(function* () {
      const catalogue = yield* catalogueAt(rig.stateDir);
      const run = yield* madeRun(rig.stateDir, { id: "r-phrase" });
      yield* catalogue.register(
        run,
        "inst",
        {
          url: "https://example.com/release",
          title: "Release",
          description: "notes",
        },
        "split",
        actor,
      );
      yield* catalogue.register(
        run,
        "inst",
        {
          url: "https://example.com/joined",
          title: "Joined",
          description: "release notes for May",
        },
        "joined",
        actor,
      );
      const titles = (query: string) =>
        catalogue
          .search({ query })
          .pipe(Effect.map((page) => Arr.map(page.items, (one) => one.title)));
      expect(yield* titles("release notes")).toEqual(["Joined"]);
      expect(yield* titles("for may")).toEqual(["Joined"]);
    }),
  ));

test("a store written before per-field search keeps a phrase inside one field once reopened", () =>
  runEffect(
    Effect.gen(function* () {
      const run = yield* madeRun(rig.stateDir, { id: "r-upgraded" });
      const none = Effect.void;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const database = yield* Layer.build(Layer.orDie(hostDatabase(rig.stateDir)));
          yield* SqliteMigrator.run({
            loader: Migrator.fromRecord(
              Rec.filter(
                migrations({
                  ledgers: none,
                  tasks: none,
                  registers: none,
                  proposals: none,
                  launches: none,
                  reports: none,
                  runRecords: none,
                  mrStates: none,
                }),
                (_, id) => Number.parseInt(id, 10) <= 43,
              ),
            ),
            table: "collie_migrations",
          }).pipe(Effect.orDie, Effect.provideContext(database));
          const written = yield* Layer.build(artefactsLayer).pipe(Effect.provideContext(database));
          yield* Context.get(written, Artefacts).register(
            run,
            "inst",
            {
              url: "https://example.com/release",
              title: "Release",
              description: "notes",
            },
            "split",
            actor,
          );
        }),
      );

      const catalogue = Context.get(yield* Layer.build(recordsAt(rig.stateDir)), Artefacts);
      const titles = (query: string) =>
        catalogue
          .search({ query })
          .pipe(Effect.map((page) => Arr.map(page.items, (one) => one.title)));
      expect(yield* titles("release notes")).toEqual([]);
      expect(yield* titles("notes")).toEqual(["Release"]);
    }),
  ));

test("the search migration fills the index from the artefacts already kept", () =>
  runEffect(
    Effect.gen(function* () {
      const built = yield* Layer.build(recordsAt(rig.stateDir));
      const catalogue = Context.get(built, Artefacts);
      const sql = Context.get(built, SqlClient.SqlClient);
      const run = yield* madeRun(rig.stateDir, { id: "r-kept" });
      yield* catalogue.register(
        run,
        "inst",
        {
          url: "https://example.com/kept",
          title: "Ledger",
          description: "kept before search",
        },
        "kept",
        actor,
      );
      yield* sql`DELETE FROM collie_migrations WHERE migration_id >= 35`;
      yield* sql`DROP TABLE collie_artefact_words`;
      yield* sql`DROP TABLE collie_artefact_slots`;
      for (const trigger of ["insert", "update", "delete"]) {
        yield* sql.unsafe(`DROP TRIGGER collie_artefact_words_${trigger}`);
      }

      yield* migrate(undefined).pipe(Effect.provideService(SqlClient.SqlClient, sql));

      const page = yield* catalogue.search({ query: "ledger" });
      expect(Arr.map(page.items, (one) => one.title)).toEqual(["Ledger"]);
    }),
  ));

test("a History Run's artefact is found, and Desktop finds the Machine holding a Run by its record", () => {
  const host = watching(rig);
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      yield* host.session(
        forge,
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            const store = yield* Store;
            const sql = yield* SqlClient.SqlClient;
            yield* store.admit({
              request: "req-old",
              run: "run-old",
              workflow: "proof",
              project: rig.projectDir,
              input: {},
              provenance: {},
              options: {},
              generation: "proof-1",
              execution: "run-old",
              task: "task-old",
              parent: null,
            });
            yield* sql`INSERT INTO collie_archive (task, archived_at) VALUES ('task-old', 1) ON CONFLICT (task) DO UPDATE SET archived_at = excluded.archived_at`;
            const run = yield* madeRun(host.dir(), { id: "run-old" });
            yield* (yield* Artefacts).register(
              run,
              "inst",
              { url: "https://example.com/ledger", title: "Old ledger" },
              "old",
              actor,
            );
          }).pipe(Effect.provide(recordsAt(host.dir())), Effect.scoped, Effect.orDie);

          const door = yield* host.door;
          const found = yield* door.artefactSearch({ query: "ledger" }).pipe(Effect.orDie);
          expect(Arr.map(found.items, (one) => [one.run, one.title])).toEqual([
            ["run-old", "Old ledger"],
          ]);
          const here = searchDoorOn("inst", {
            machine: { profile: "local", name: "here" },
            desktop: door,
          });
          expect(yield* here.has("run-old").pipe(Effect.orDie)).toBe(true);
          expect(yield* here.has("run-none").pipe(Effect.orDie)).toBe(false);
        }),
      );
    }),
  );
});

test("the Flock's search asks a named Project's Machine alone for its own artefacts, and a search without the flag asks for none", () =>
  runEffect(
    Effect.gen(function* () {
      const askedA: Array<ArtefactSearch> = [];
      const askedB: Array<ArtefactSearch> = [];
      const sources: Array<SearchSource<never>> = [
        { machine: "alpha", reach: Effect.succeed(hostOf("inst-a", [], [], askedA)) },
        { machine: "beta", reach: Effect.succeed(hostOf("inst-b", [], [], askedB)) },
      ];
      yield* searchFlock(sources, { query: "brief" });
      yield* searchFlock(sources, { projects: true });
      yield* searchFlock(sources, { project: "beta:project-1", projects: true });
      const owners = (asked: ReadonlyArray<ArtefactSearch>) =>
        Arr.map(asked, (one) => [one.project, one.projects]);
      expect(owners(askedA)).toEqual([
        [undefined, undefined],
        [undefined, true],
      ]);
      expect(owners(askedB)).toEqual([
        [undefined, undefined],
        [undefined, true],
        ["project-1", true],
      ]);
    }),
  ));
