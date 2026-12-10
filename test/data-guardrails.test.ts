import { expect, test } from "bun:test";
import { Effect, FileSystem, Order, Path } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { stringifyJson } from "../src/json";
import { dataGuardrailOverrides } from "../tools/oxlint/collie/data-guardrails";
import { exec } from "./support/command";
import { runEffect } from "./support/effect";
import { root } from "./support/host";

const lint = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-data-guardrails-" });
    yield* fs.writeFileString(
      `${dir}/.oxlintrc.json`,
      stringifyJson({
        plugins: [],
        categories: { correctness: "off" },
        jsPlugins: [{ name: "collie", specifier: `${root}tools/oxlint/collie/index.ts` }],
        overrides: dataGuardrailOverrides,
      }),
    );
    for (const [path, text] of Rec.toEntries(files)) {
      yield* fs.makeDirectory(paths.dirname(`${dir}/${path}`), { recursive: true });
      yield* fs.writeFileString(`${dir}/${path}`, text);
    }
    const ran = yield* exec(
      [`${root}node_modules/.bin/oxlint`, "-c", ".oxlintrc.json", "--format", "unix", "src"],
      { cwd: dir },
    );
    return Arr.flatMap(Str.split(ran.stdout, "\n"), (line) => {
      const found = /^(src\/[^:]+):\d+:\d+: (.*) \[(?:Error|Warning)\/collie\(([^)]+)\)\]$/.exec(
        line,
      );
      return found === null ? [] : [{ file: found[1], rule: `collie/${found[3]}` }];
    });
  }).pipe(Effect.scoped);

test("collie/no-effect-decode-in-loop catches codecs built inside loops and allows hoisted codecs", () =>
  runEffect(
    Effect.map(
      lint({
        "src/bad.ts": `import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
const Item = Schema.Struct({ id: Schema.String });
export const a = (rows: ReadonlyArray<unknown>) =>
  Arr.map(rows, (row) => Schema.decodeUnknownOption(Item)(row));
export const b = (rows: ReadonlyArray<unknown>) =>
  Effect.forEach(rows, (row) => Schema.decodeUnknownEffect(Item)(row));
export const c = (rows: ReadonlyArray<unknown>) => {
  const out = [];
  for (const row of rows) {
    out.push(Schema.decodeOption(Item)(row));
  }
  return out;
};
`,
        "src/good.ts": `import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
const Item = Schema.Struct({ id: Schema.String });
const decodeItemOption = Schema.decodeUnknownOption(Item);
const decodeItemEffect = Schema.decodeUnknownEffect(Item);
export const a = (rows: ReadonlyArray<unknown>) => Arr.map(rows, decodeItemOption);
export const b = (rows: ReadonlyArray<unknown>) => Effect.forEach(rows, decodeItemEffect);
`,
      }),
      (found) =>
        expect(
          Arr.sort(
            Arr.map(found, (one) => `${one.file}:${one.rule}`),
            Order.String,
          ),
        ).toEqual([
          "src/bad.ts:collie/no-effect-decode-in-loop",
          "src/bad.ts:collie/no-effect-decode-in-loop",
          "src/bad.ts:collie/no-effect-decode-in-loop",
        ]),
    ),
  ));

test("collie/no-n-plus-one-query catches sql templates and store/records point reads inside loops", () =>
  runEffect(
    Effect.map(
      lint({
        "src/bad.ts": `import { Effect } from "effect";
declare const sql: (parts: TemplateStringsArray, ...values: ReadonlyArray<unknown>) => Effect.Effect<void>;
declare const store: { run: (id: string) => Effect.Effect<void> };
declare const records: { lines: (id: string, j: string) => Effect.Effect<void> };
export const loopSql = (ids: ReadonlyArray<string>) =>
  Effect.forEach(ids, (id) => sql\`SELECT * FROM collie_runs WHERE run = \${id}\`);
export const loopStore = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    for (const id of ids) {
      yield* store.run(id);
      yield* records.lines(id, "steps.jsonl");
    }
  });
`,
        "src/good.ts": `import { Effect } from "effect";
declare const sql: (parts: TemplateStringsArray, ...values: ReadonlyArray<unknown>) => Effect.Effect<void>;
declare const records: { linesOf: (ids: ReadonlyArray<string>, j: string) => Effect.Effect<void> };
export const batched = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* sql\`SELECT * FROM collie_runs\`;
    yield* records.linesOf(ids, "steps.jsonl");
  });
`,
      }),
      (found) =>
        expect(
          Arr.sort(
            Arr.map(found, (one) => `${one.file}:${one.rule}`),
            Order.String,
          ),
        ).toEqual([
          "src/bad.ts:collie/no-n-plus-one-query",
          "src/bad.ts:collie/no-n-plus-one-query",
          "src/bad.ts:collie/no-n-plus-one-query",
        ]),
    ),
  ));

test("collie/no-wide-without-rowid flags wide TEXT payload tables and allows narrow or ROWID tables", () =>
  runEffect(
    Effect.map(
      lint({
        "src/bad.ts": `declare const sql: (parts: TemplateStringsArray) => void;
sql\`CREATE TABLE bad_lines (run TEXT NOT NULL, seq INTEGER NOT NULL, line TEXT NOT NULL, PRIMARY KEY (run, seq)) WITHOUT ROWID\`;
sql\`CREATE TABLE bad_items (id TEXT PRIMARY KEY, record TEXT NOT NULL) WITHOUT ROWID\`;
`,
        "src/good.ts": `declare const sql: (parts: TemplateStringsArray) => void;
sql\`CREATE TABLE good_lines (run TEXT NOT NULL, seq INTEGER NOT NULL, line TEXT NOT NULL, PRIMARY KEY (run, seq))\`;
sql\`CREATE TABLE good_activity (run TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID\`;
`,
      }),
      (found) =>
        expect(
          Arr.sort(
            Arr.map(found, (one) => `${one.file}:${one.rule}`),
            Order.String,
          ),
        ).toEqual([
          "src/bad.ts:collie/no-wide-without-rowid",
          "src/bad.ts:collie/no-wide-without-rowid",
        ]),
    ),
  ));

test("collie/no-json-extract-in-where flags WHERE/ORDER BY json_extract and allows DDL indexes and projections", () =>
  runEffect(
    Effect.map(
      lint({
        "src/bad.ts": `declare const sql: (parts: TemplateStringsArray, ...values: ReadonlyArray<unknown>) => void;
const pid = "p1";
sql\`SELECT id FROM collie_tasks WHERE json_extract(record, '$.project.id') = \${pid}\`;
sql\`SELECT id FROM collie_tasks ORDER BY json_extract(record, '$.at')\`;
sql\`json_extract(record, '$.project.id') = \${pid}\`;
`,
        "src/good.ts": `declare const sql: (parts: TemplateStringsArray, ...values: ReadonlyArray<unknown>) => void;
const pid = "p1";
sql\`CREATE INDEX idx_tasks_proj ON collie_tasks (json_extract(record, '$.project.id'))\`;
sql\`SELECT id FROM collie_tasks WHERE project_id = \${pid}\`;
`,
      }),
      (found) =>
        expect(
          Arr.sort(
            Arr.map(found, (one) => `${one.file}:${one.rule}`),
            Order.String,
          ),
        ).toEqual([
          "src/bad.ts:collie/no-json-extract-in-where",
          "src/bad.ts:collie/no-json-extract-in-where",
          "src/bad.ts:collie/no-json-extract-in-where",
        ]),
    ),
  ));
