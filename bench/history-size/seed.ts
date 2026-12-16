import { Database } from "bun:sqlite";
import type { SQLQueryBindings } from "bun:sqlite";
import { existsSync, linkSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { Effect, Schedule, Stream } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { sectionOf } from "../../src/board-model";
import type { Section, TaskView } from "../../src/board-model";
import { frontDoor, socketOf } from "../../src/host";
import type { HostClient } from "../../src/host";
import { stringifyJson } from "../../src/json";
import type { FakeHc } from "../../test/support/fake-hc";

export const EACH = 5;
export const mrUrl = (at: number) =>
  `https://gitlab.bench.invalid/bench/live/-/merge_requests/${at}`;

export interface Expected {
  readonly id: string;
  readonly section: Section;
  readonly unseen: boolean;
  readonly mr: string | null;
}

export interface Seeded {
  readonly live: ReadonlyArray<Expected>;
  readonly asking: ReadonlyArray<string>;
  readonly working: ReadonlyArray<{ readonly run: string; readonly agent: string }>;
  readonly finished: ReadonlyArray<string>;
  readonly template: ReadonlyArray<string>;
}

const until = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  read.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("2 minutes"),
  );

export const followed = (door: Effect.Success<ReturnType<typeof frontDoor>>) =>
  Effect.map(door.capabilities(), (offered) => (offered.faces ? door.faces() : door.board()));

export const boardNow = (state: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const door = yield* frontDoor(socketOf(state));
      const first = yield* Stream.runHead(yield* followed(door));
      if (first._tag === "None" || first.value._tag !== "Snapshot") {
        return yield* Effect.die(new Error("the board's first message was no Snapshot"));
      }
      return first.value.tasks;
    }),
  );

export const mismatches = (expected: ReadonlyArray<Expected>, tasks: ReadonlyArray<TaskView>) => {
  const published = new Map(tasks.map((task) => [task.id, task]));
  const wrong: Array<string> = [];
  for (const want of expected) {
    const got = published.get(want.id);
    published.delete(want.id);
    if (got === undefined) {
      wrong.push(`${want.id} is missing`);
      continue;
    }
    const seen = { section: sectionOf(got), unseen: got.unseen === true, mr: got.mr };
    if (seen.section !== want.section || seen.unseen !== want.unseen || seen.mr !== want.mr) {
      wrong.push(`${want.id} is ${stringifyJson(seen)}, not ${stringifyJson(want)}`);
    }
  }
  return [...wrong, ...[...published.keys()].map((id) => `${id} should not be on the board`)];
};

export const seedLive = Effect.fn("HistorySize.seedLive")(function* (world: {
  readonly client: HostClient;
  readonly core: FakeHc;
  readonly state: string;
  readonly project: string;
  readonly queue: string;
}) {
  const { client, core, state } = world;
  const random = yield* SecureRandom.SecureRandom;
  const start = (on: string, mr = "", parent?: string) =>
    Effect.flatMap(random.uuidV4(), (request) => {
      const asked: Parameters<HostClient["start"]>[0] = {
        project: world.project,
        id: "bench-live",
        request,
        input: { on, mr },
      };
      return client.start(parent === undefined ? asked : { ...asked, parent });
    }).pipe(Effect.map(({ runId }) => runId));
  const each = (on: string, mr: (at: number) => string = () => "") =>
    Effect.forEach(
      Array.from({ length: EACH }, (_, at) => at + 1),
      (at) => start(on, mr(at)),
      { concurrency: "unbounded" },
    );
  const view = (runId: string) => client.run({ runId });
  const complete = (runId: string) =>
    until(view(runId), (seen) => seen?.status.status === "complete");

  // WARNING: the fake agent answers prompts in order; the first finishes the History, every later one keeps working, owing its Output.
  writeFileSync(
    world.queue,
    stringifyJson([
      { verdict: "clean", note: "history" },
      ...Array.from({ length: 1000 }, () => ({ writes: [], output: null, owed: true })),
    ]),
  );
  const lead = yield* start("agent");
  const [[asking, mrs, finished]] = yield* Effect.all(
    [
      Effect.all([each("ask"), each("mr", mrUrl), each("done")], { concurrency: "unbounded" }),
      complete(lead),
    ],
    { concurrency: "unbounded" },
  );
  const report = `${state}/runs/${lead}/handoffs/report.md`;
  mkdirSync(`${state}/runs/${lead}/handoffs`, { recursive: true });
  writeFileSync(report, "# Report\n\nThe work was reviewed.\n");
  yield* client.artefactRegister({
    runId: lead,
    request: yield* random.uuidV4(),
    path: report,
    title: "Review report",
  });
  const follow = yield* start("done", "", lead);
  yield* complete(follow);

  const agents = yield* each("agent");
  yield* Effect.forEach(
    asking,
    (run) => until(view(run), (seen) => (seen?.waiting.length ?? 0) > 0),
    {
      concurrency: "unbounded",
      discard: true,
    },
  );
  yield* Effect.forEach([...mrs, ...finished], complete, {
    concurrency: "unbounded",
    discard: true,
  });
  const tasks = yield* until(boardNow(state), (now) =>
    agents.every((run) => (now.find((task) => task.id === run)?.agents.length ?? 0) > 0),
  );
  const working = agents.map((run) => ({
    run,
    agent: tasks.find((task) => task.id === run)!.agents[0]!.name,
  }));
  for (const one of working) {
    yield* core.report(one.agent, "working");
  }
  const live: Array<Expected> = [
    ...asking.map((id) => ({ id, section: "needs-you" as const, unseen: false, mr: null })),
    ...mrs.map((id, at) => ({ id, section: "waiting" as const, unseen: false, mr: mrUrl(at + 1) })),
    ...agents.map((id) => ({ id, section: "working" as const, unseen: false, mr: null })),
    ...finished.map((id) => ({ id, section: "finished" as const, unseen: true, mr: null })),
  ];
  const seeded: Seeded = { live, asking, working, finished, template: [lead, follow] };
  return seeded;
});

const SKIPPED = new Set([
  "collie_cards",
  "collie_migrations",
  "collie_generations",
  "collie_module_revisions",
  "collie_branches",
  "collie_merge_requests",
  "cluster_migrations",
  "cluster_runner_migrations",
  "cluster_runners",
  "cluster_locks",
  "sqlite_sequence",
]);
const CLUSTER_IDS = new Set(["id", "request_id", "reply_id", "last_reply_id"]);
const ISO = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z?/g;
const EPOCH_MS = /\b1[78]\d{11}\b/g;
const HEX16 = /\b[0-9a-f]{16}\b/g;
const inEpochMs = (value: number) => value > 1.7e12 && value < 1.9e12;

const shifted = (text: string, by: number) =>
  text
    .replaceAll(ISO, (at) => {
      const iso = at.includes("T") ? at : `${at.replace(" ", "T")}Z`;
      const moved = new Date(Date.parse(iso) + by).toISOString();
      return at.includes("T") ? moved : moved.slice(0, 19).replace("T", " ");
    })
    .replaceAll(EPOCH_MS, (ms) => String(Number(ms) + by));

const hex = (value: number, width: number) => value.toString(16).padStart(width, "0");

// WARNING: a copy renames every id a Run owns, or two copies share a ledger, an execution or a request.
export const cloneHistory = (
  state: string,
  template: ReadonlyArray<string>,
  runs: number,
  by: number,
) => {
  const db = new Database(`${state}/host.db`, { safeIntegers: true });
  try {
    const archivedAt = Date.now() + by;
    const owned = db
      .query<{ run: string; execution: string; request: string }, Array<string>>(
        `SELECT run, execution, request FROM collie_runs WHERE run IN (${template.map(() => "?").join(",")})`,
      )
      .all(...template);
    const executions = owned.map((one) => one.execution);
    const copies = Math.max(0, Math.floor(runs / template.length) - 1);
    const renamed = (copy: number) =>
      new Map(
        owned.flatMap((one, at) => {
          const n = copy * template.length + at;
          return [
            [one.run, `run-${hex(0xb0_00_00_00 + n, 8)}`],
            [one.execution, hex(n, 32)],
            [one.request, `00000000-0000-4000-8000-${hex(n, 12)}`],
          ] as const;
        }),
      );
    const tables = db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((one) => one.name)
      // WARNING: the artefact word index and its shadow tables follow collie_artefacts through its triggers.
      .filter(
        (name) =>
          !SKIPPED.has(name) &&
          !name.startsWith("collie_artefact_words") &&
          name !== "collie_artefact_slots",
      );
    db.exec("PRAGMA synchronous = OFF");
    const basePattern = new RegExp(
      owned.flatMap((one) => [one.run, one.execution, one.request]).join("|"),
      "g",
    );
    db.transaction(() => {
      for (const table of tables) {
        const columns = db
          .query<{ name: string; type: string; pk: number; hidden: number }, [string]>(
            "SELECT name, type, CAST(pk AS REAL) AS pk, CAST(hidden AS REAL) AS hidden FROM pragma_table_xinfo(?)",
          )
          .all(table)
          .filter((column) => column.hidden === 0);
        const cluster = table.startsWith("cluster_");
        const rowid =
          !cluster &&
          columns.filter((column) => column.pk > 0).length === 1 &&
          columns.some((column) => column.pk === 1 && /INT/i.test(column.type));
        const kept = columns.filter((column) => !(rowid && column.pk === 1));
        const texts = kept.filter((column) => !/INT|REAL|BOOL/i.test(column.type));
        const tokens = [...template, ...executions];
        const where =
          table === "cluster_replies"
            ? `request_id IN (SELECT id FROM cluster_messages WHERE entity_id IN (${executions.map(() => "?").join(",")}))`
            : texts
                .map((column) => tokens.map(() => `instr("${column.name}", ?) > 0`).join(" OR "))
                .join(" OR ");
        const bound = table === "cluster_replies" ? executions : texts.flatMap(() => tokens);
        if (where === "") {
          continue;
        }
        const rows = db
          .query<Record<string, SQLQueryBindings>, Array<string>>(
            `SELECT * FROM "${table}" WHERE ${where}`,
          )
          .all(...bound);
        if (rows.length === 0) {
          continue;
        }
        db.query<unknown, Array<string>>(`DELETE FROM "${table}" WHERE ${where}`).run(...bound);
        const insert = db.query(
          `INSERT INTO "${table}" (${kept.map((column) => `"${column.name}"`).join(", ")}) VALUES (${kept.map(() => "?").join(", ")})`,
        );
        const prepared = rows.map((row) =>
          kept.map((column) => {
            const value = row[column.name];
            if (typeof value === "string") {
              return shifted(value, by);
            }
            if (typeof value === "bigint") {
              return inEpochMs(Number(value)) ? value + BigInt(by) : value;
            }
            return value ?? null;
          }),
        );
        const clusterCols = kept.map((column) => cluster && CLUSTER_IDS.has(column.name));
        for (const baseRow of prepared) {
          insert.run(...baseRow);
        }
        for (let copy = 0; copy < copies; copy++) {
          const names = renamed(copy);
          const shiftId = BigInt(copy + 1) * 1_000_000_000n;
          for (const baseRow of prepared) {
            insert.run(
              ...baseRow.map((value, idx) => {
                if (typeof value === "string") {
                  return value
                    .replaceAll(basePattern, (id) => names.get(id)!)
                    .replaceAll(HEX16, (token) =>
                      hex(Number(BigInt(Bun.hash(`${token}:${copy}`)) % 2n ** 52n), 16),
                    );
                }
                if (typeof value === "bigint" && clusterCols[idx]) {
                  return value - shiftId;
                }
                return value;
              }),
            );
          }
        }
      }
      db.query(`DELETE FROM collie_cards WHERE task IN (${template.map(() => "?").join(",")})`).run(
        ...template,
      );
      db.query(`
        INSERT INTO collie_archive (task, archived_at)
        SELECT COALESCE(task, run), ? FROM collie_runs WHERE admitted <= ?
        ON CONFLICT (task) DO UPDATE SET archived_at = excluded.archived_at
      `).run(archivedAt, new Date(archivedAt).toISOString());
    })();
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const linked = (from: string, to: string) => {
      mkdirSync(to, { recursive: true });
      for (const entry of readdirSync(from, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          linked(`${from}/${entry.name}`, `${to}/${entry.name}`);
        } else {
          linkSync(`${from}/${entry.name}`, `${to}/${entry.name}`);
        }
      }
    };
    for (const under of readdirSync(state, { withFileTypes: true })) {
      for (const run of template) {
        const from = `${state}/${under.name}/${run}`;
        if (!under.isDirectory() || !existsSync(from)) {
          continue;
        }
        for (let copy = 0; copy < copies; copy++) {
          linked(from, `${state}/${under.name}/${renamed(copy).get(run)!}`);
        }
      }
    }
    return template.length * (copies + 1);
  } finally {
    db.close();
  }
};
