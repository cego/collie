import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Effect, Schema } from "effect";
import { Disposition } from "./board-model";
import * as SqlClient from "effect/sql/SqlClient";
import { appendRunJournal, readRunJournal, runJournal } from "./journal";
import { DISPOSITION_JOURNAL } from "./run-records";

const RecordJson = Schema.fromJsonString(Disposition);
const decodeRecord = Schema.decodeOption(RecordJson);

export const dispositionPath = (runDir: string) => runJournal(runDir, DISPOSITION_JOURNAL);

export const recordDisposition = Effect.fn("Disposition.record")(function* (
  runDir: string,
  line: Disposition,
) {
  yield* appendRunJournal(dispositionPath(runDir), RecordJson, line);
});

export const readDispositions = Effect.fn("Disposition.read")(function* (runDir: string) {
  return yield* readRunJournal(dispositionPath(runDir), RecordJson);
});

const NONE_DISPOSED: ReadonlyMap<string, Disposition> = new Map();

// WARNING: each Run's last Disposition line that decodes, from collie_run_disposition_latest in one statement.
export const latestDispositions = (runs: ReadonlyArray<string>) =>
  runs.length === 0
    ? Effect.succeed(NONE_DISPOSED)
    : Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly run: string; readonly line: string }>`
          SELECT run, line FROM collie_run_disposition_latest WHERE run IN ${sql.in(Arr.dedupe(runs))}
        `;
        const read: ReadonlyMap<string, Disposition> = new Map(
          Arr.flatMap(rows, (row) =>
            Option.match(decodeRecord(row.line), {
              onNone: () => [],
              onSome: (line) => [[row.run, line] as const],
            }),
          ),
        );
        return read;
      }).pipe(Effect.orDie);

export const refWords = (ref: string) => Str.split(ref, /[\s;,]+/);

export const qualifiedRuns = (ref: string) =>
  Arr.flatMap(refWords(ref), (word) => {
    const match = /^([^:/]+):(run-[\w.-]+)$/.exec(word);
    return match === null ? [] : [{ machine: match[1]!, run: match[2]! }];
  });

export const refRuns = (ref: string, machine: string) => {
  const names = new Set([machine, Str.split(machine, ".")[0]]);
  return Arr.flatMap(refWords(ref), (word) => {
    const colon = Option.getOrElse(Str.indexOf(":")(word), () => -1);
    if (colon < 0) {
      return [word];
    }
    return names.has(Str.slice(0, colon)(word)) ? [Str.slice(colon + 1)(word)] : [];
  });
};

// WARNING: a correction is a new line rather than an edit, so the history of what people believed is kept.
export function latest(lines: ReadonlyArray<Disposition>) {
  return lines.length === 0 ? null : lines.at(-1)!;
}

export function statusLine(status: string, line: Disposition | null) {
  if (line === null) {
    return status;
  }
  const where = line.ref === "" ? "" : ` ${line.ref}`;
  return `${status} · ${line.kind}${where} by ${line.by}`;
}
