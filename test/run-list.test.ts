import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Result, Schema, flow } from "effect";
import { PARKED, foundationLayer, runDir } from "../src/engine";
import { RunRecords } from "../src/run-records";
import { Store } from "../src/store";
import { SqlClient } from "effect/sql";
import { stopHost } from "./support/host";
import { connect } from "../src/host";
import { firstFound } from "../src/run-list";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const Page = Schema.Struct({
  runs: Schema.Array(Schema.Struct({ runId: Schema.String })),
  complete: Schema.Boolean,
  next: Schema.NullOr(Schema.String),
  cursor: Schema.String,
  omitted: Schema.Int,
});
const pageOf = (envelope: { readonly data?: unknown }) =>
  Schema.decodeUnknownEffect(Page)(envelope.data).pipe(Effect.orDie);

const encode = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

const idOf = (n: number) => `run-${pipe(String(n), Str.padStart(3, "0"))}`;

const recorded = (world: World, count: number, parked: ReadonlyArray<number> = []) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const records = yield* RunRecords;
    for (let n = 0; n < count; n++) {
      yield* store.admit({
        request: idOf(n),
        run: idOf(n),
        workflow: "proof",
        project: world.project,
        input: {},
        provenance: {},
        options: {},
        generation: "proof-1",
        execution: idOf(n),
        task: null,
        parent: null,
      });
    }
    for (const n of parked) {
      yield* records.setControl(PARKED, idOf(n), "waits on a human");
    }
  }).pipe(Effect.provide(foundationLayer({ dir: world.state })), Effect.scoped, Effect.orDie);

const admitted = (
  world: World,
  runs: ReadonlyArray<{ readonly n: number; readonly task?: string; readonly parent?: number }>,
  archived: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const sql = yield* SqlClient.SqlClient;
    for (const { n, task, parent } of runs) {
      yield* store.admit({
        request: idOf(n),
        run: idOf(n),
        workflow: "proof",
        project: world.project,
        input: {},
        provenance: {},
        options: {},
        generation: "proof-1",
        execution: idOf(n),
        task: task ?? null,
        parent: parent === undefined ? null : idOf(parent),
      });
    }
    for (const card of archived) {
      yield* sql`
        INSERT INTO collie_archive (task, archived_at) VALUES (${card}, 1)
        ON CONFLICT (task) DO UPDATE SET archived_at = excluded.archived_at
      `;
    }
  }).pipe(Effect.provide(foundationLayer({ dir: world.state })), Effect.scoped, Effect.orDie);

const list = (world: World, args: ReadonlyArray<string> = []) =>
  collie(world, ["run", "list", ...args]);

test("run list answers the 50 newest summaries, and following next pages through the rest once each", () =>
  proves(
    "collie-run-list-pages-",
    (world) =>
      Effect.gen(function* () {
        yield* recorded(world, 120);
        const first = yield* pageOf((yield* list(world)).envelope);
        expect(Arr.map(first.runs, (one) => one.runId)).toEqual(
          Arr.makeBy(50, (i) => idOf(119 - i)),
        );
        expect(first.complete).toBe(false);
        expect(first.omitted).toBe(70);
        expect(first.runs[0]).not.toHaveProperty("input");

        const seen = Arr.map(first.runs, (one) => one.runId);
        let page = first;
        while (page.next !== null) {
          page = yield* pageOf((yield* list(world, ["--after", page.next])).envelope);
          seen.push(...Arr.map(page.runs, (one) => one.runId));
        }
        expect(page.complete).toBe(true);
        expect(page.omitted).toBe(0);
        expect(seen).toEqual(Arr.makeBy(120, (i) => idOf(119 - i)));
      }),
    [],
  ));

test("run list lists the Runs of Live Tasks, and --all pages History newest first with a next that new Runs do not move", () =>
  proves(
    "collie-run-list-history-",
    (world) =>
      Effect.gen(function* () {
        yield* admitted(
          world,
          Arr.makeBy(6, (n) => ({ n })),
          [idOf(1), idOf(3)],
        );
        const live = yield* pageOf((yield* list(world)).envelope);
        expect(Arr.map(live.runs, (one) => one.runId)).toEqual([
          idOf(5),
          idOf(4),
          idOf(2),
          idOf(0),
        ]);
        expect(live.complete).toBe(true);

        const first = yield* pageOf((yield* list(world, ["--all", "--limit", "2"])).envelope);
        const seen = Arr.map(first.runs, (one) => one.runId);
        yield* admitted(world, [{ n: 6 }, { n: 7 }]);
        let page = first;
        while (page.next !== null) {
          page = yield* pageOf((yield* list(world, ["--after", page.next])).envelope);
          seen.push(...Arr.map(page.runs, (one) => one.runId));
        }
        expect(seen).toEqual(Arr.makeBy(6, (i) => idOf(5 - i)));
        expect(page.complete).toBe(true);
      }),
    [],
  ));

test("the host answers at most 500 Runs a page and refuses to be asked for more, by page or by name", () =>
  proves(
    "collie-run-list-bounded-",
    (world) =>
      Effect.gen(function* () {
        yield* recorded(world, 501);
        const refused = yield* list(world, ["--all", "--limit", "501"]);
        expect(refused.envelope.error?.code).toBe("invalid_input");

        const client = yield* connect(world.state);
        const asked = {
          task: null,
          all: true,
          states: [],
          full: true,
          after: null,
          since: null,
        } as const;
        expect((yield* Effect.exit(client.runPage({ ...asked, limit: 10_000 })))._tag).toBe(
          "Failure",
        );
        expect(
          (yield* Effect.exit(client.runs({ _tag: "runs", runs: Arr.makeBy(501, idOf) })))._tag,
        ).toBe("Failure");
        const unbounded = yield* client.runPage({ ...asked, limit: null }).pipe(Effect.orDie);
        expect(unbounded.runs.length).toBe(500);
        expect(unbounded.views?.length).toBe(500);
        expect(unbounded.omitted).toBe(1);
        yield* stopHost(world.state);
      }),
    [],
  ));

test("a search through History reads page after page until it has found as many as it wants", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const runs = Arr.makeBy(120, (n) => ({ runId: idOf(119 - n), created: idOf(119 - n) }));
      const read: Array<string | null> = [];
      const page = (after: { readonly runId: string } | null) =>
        Effect.sync(() => {
          read.push(after?.runId ?? null);
          const from =
            after === null
              ? 0
              : Option.getOrElse(
                  Arr.findFirstIndex(runs, (one) => one.runId === after.runId),
                  () => -1,
                ) + 1;
          return {
            runs: runs.slice(from, from + 50),
            omitted: Math.max(0, runs.length - from - 50),
          };
        });
      const planned = (run: string) => Effect.succeed(run === idOf(10) || run === idOf(5));

      expect(yield* firstFound(page, planned, 5)).toEqual([idOf(10), idOf(5)]);
      expect(read).toEqual([null, idOf(70), idOf(20)]);
      read.length = 0;
      expect(yield* firstFound(page, planned, 1)).toEqual([idOf(10)]);
      expect(read).toEqual([null, idOf(70), idOf(20)]);
    }),
  ));

test("run show lists the children of a Run whose Task is History", () =>
  proves(
    "collie-run-show-history-",
    (world) =>
      Effect.gen(function* () {
        yield* admitted(
          world,
          [
            { n: 0, task: "task-h" },
            { n: 1, task: "task-h", parent: 0 },
            { n: 2, task: "task-h", parent: 0 },
            { n: 3, task: "task-h", parent: 1 },
          ],
          ["task-h"],
        );
        expect((yield* pageOf((yield* list(world)).envelope)).runs).toEqual([]);
        const client = yield* connect(world.state);
        const shown = yield* client.shown({ runId: idOf(0) }).pipe(Effect.orDie);
        expect(Arr.map(shown?.children ?? [], (one) => one.runId).sort()).toEqual([
          idOf(1),
          idOf(2),
        ]);
        yield* stopHost(world.state);
      }),
    [],
  ));

test("--status parked lists only the parked Runs, and --since a cursor only the Runs changed after it", () =>
  proves(
    "collie-run-list-filters-",
    (world) =>
      Effect.gen(function* () {
        yield* recorded(world, 12, [3, 7]);
        const parked = yield* pageOf((yield* list(world, ["--status", "parked"])).envelope);
        expect(Arr.map(parked.runs, (one) => one.runId)).toEqual([idOf(7), idOf(3)]);
        expect(parked.complete).toBe(true);

        const before = yield* pageOf((yield* list(world)).envelope);
        for (const n of [2, 9]) {
          expect((yield* collie(world, ["run", "hold", idOf(n), "--reason", "test"])).exit).toBe(0);
        }
        const since = yield* pageOf((yield* list(world, ["--since", before.cursor])).envelope);
        expect(Arr.map(since.runs, (one) => one.runId)).toEqual([idOf(9), idOf(2)]);
      }),
    [],
  ));

test("a next token given to --since is refused as invalid input, and one from before a restart as stale", () =>
  proves(
    "collie-run-list-tokens-",
    (world) =>
      Effect.gen(function* () {
        yield* recorded(world, 5);
        const first = yield* pageOf((yield* list(world, ["--limit", "2"])).envelope);
        expect(first.next).not.toBeNull();

        const misplaced = yield* list(world, ["--since", first.next!]);
        expect(misplaced.envelope.error?.code).toBe("invalid_input");
        expect(misplaced.envelope.error?.message).toContain("--after");

        yield* stopHost(world.state);
        const stale = yield* list(world, ["--after", first.next!]);
        expect(stale.envelope.error?.code).toBe("stale_cursor");
        const staleCursor = yield* list(world, ["--since", first.cursor]);
        expect(staleCursor.envelope.error?.code).toBe("stale_cursor");
      }),
    [],
  ));

const FullView = Schema.Struct({
  runs: Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      input: Schema.Record(Schema.String, Schema.Json),
      status: Schema.Struct({ status: Schema.String }),
      machine: Schema.String,
    }),
  ),
  complete: Schema.Boolean,
});

test("--fields full with no limit lists the newest 50 Runs in their whole view", () =>
  proves(
    "collie-run-list-full-",
    (world) =>
      Effect.gen(function* () {
        yield* recorded(world, 60);
        const full = yield* Schema.decodeUnknownEffect(FullView)(
          (yield* list(world, ["--fields", "full"])).envelope.data,
        ).pipe(Effect.orDie);
        expect(full.runs.length).toBe(50);
        expect(full.complete).toBe(false);
        expect(full.runs[0]?.input).toEqual({});
      }),
    [],
  ));

const Outputs = Schema.Struct({
  outputs: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      step: Schema.optional(Schema.String),
      verdict: Schema.optional(Schema.NullOr(Schema.String)),
      summary: Schema.optional(Schema.NullOr(Schema.String)),
      findings: Schema.optional(Schema.NullOr(Schema.Int)),
      read: Schema.optional(Schema.String),
      value: Schema.optional(Schema.Json),
    }),
  ),
});

test("run output answers each Output's summary and where to read it, and --full answers them whole", () =>
  proves(
    "collie-run-output-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* recorded(world, 1);
        const dir = runDir(world.state, idOf(0));
        const patch = "diff --git a/x b/x\n+changed\n";
        const written = {
          "build.json": { verdict: "clean", summary: "Built it.", findings: [] },
          "review/round-1.json": {
            verdict: "findings",
            summary: "Two things.",
            findings: [{ title: "one" }, { title: "two" }],
          },
          "diff.json": { head: "abc", patches: { x: patch } },
        };
        for (const [path, value] of Rec.toEntries(written)) {
          yield* fs.makeDirectory(`${dir}/review`, { recursive: true });
          yield* fs.writeFileString(`${dir}/${path}`, encode(value));
        }

        const said = yield* collie(world, ["run", "output", idOf(0)]);
        expect(encode(said.envelope.data)).not.toContain("+changed");
        const summary = yield* Schema.decodeUnknownEffect(Outputs)(said.envelope.data);
        expect(summary.outputs).toEqual([
          {
            path: "build.json",
            step: "build",
            verdict: "clean",
            summary: "Built it.",
            findings: 0,
            read: `collie run output ${idOf(0)} --full --path build.json`,
          },
          {
            path: "diff.json",
            step: "diff",
            verdict: null,
            summary: null,
            findings: null,
            read: `collie run output ${idOf(0)} --full --path diff.json`,
          },
          {
            path: "review/round-1.json",
            step: "review/round-1",
            verdict: "findings",
            summary: "Two things.",
            findings: 2,
            read: `collie run output ${idOf(0)} --full --path review/round-1.json`,
          },
        ]);

        const full = yield* Schema.decodeUnknownEffect(Outputs)(
          (yield* collie(world, ["run", "output", idOf(0), "--full"])).envelope.data,
        );
        expect(full.outputs).toEqual([
          { path: "build.json", value: written["build.json"] },
          { path: "diff.json", value: written["diff.json"] },
          { path: "review/round-1.json", value: written["review/round-1.json"] },
        ]);
        const one = yield* Schema.decodeUnknownEffect(Outputs)(
          (yield* collie(world, ["run", "output", idOf(0), "--full", "--path", "diff.json"]))
            .envelope.data,
        );
        expect(one.outputs).toEqual([{ path: "diff.json", value: written["diff.json"] }]);
      }).pipe(Effect.orDie),
    [],
  ));
