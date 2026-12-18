import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Order from "effect/Order";
import * as Rec from "effect/Record";
import { Effect, FileSystem, Option, Schema } from "effect";
import { readControl, readingContext } from "./compaction";
import type { CompactionPorts } from "./compaction";
import { launchDir, readLaunches, stemOf } from "./launches";
import type { Launched } from "./launches";
import { shell } from "./mr";
import { RunRecords, runOfDir } from "./run-records";
import { isoAt, nowIso } from "./time";
import { readSource, Source, UsageEntry } from "./usage-ledger-model";
import type { Reading, Startup, UsageTotalRow } from "./usage-ledger-model";

export interface LedgerDeps {
  readonly dir: string;
}

export interface LedgerAt {
  readonly run: string;
  readonly agent: string;
  readonly step?: string;
  readonly heal?: boolean;
}

export interface LedgerAgent {
  readonly harness: string;
  readonly cwd: string;
  readonly dir: string;
}

const UsageJson = Schema.fromJsonString(UsageEntry);
const decodeUsage = Schema.decodeUnknownOption(UsageJson);

const summaryEntriesOf = (totals: ReadonlyArray<UsageTotalRow>) =>
  Arr.map(totals, (row) => {
    const entry: UsageEntry = {
      what: "request",
      key: `totals:${row.model}`,
      at: row.updated_at,
      agent: "summary",
      session: "summary",
      parent: null,
      step: "summary",
      harness: "summary",
      model: row.model === "" ? null : row.model,
      effort: null,
      head: null,
      count: row.requests,
      input: row.input_tokens,
      cacheRead: row.cache_read_tokens,
      cacheCreation: row.cache_write_tokens,
      output: row.output_tokens,
      reasoning: row.reasoning_tokens,
    };
    return entry;
  });

export const appendUsage = (runDir: string, entry: UsageEntry) =>
  RunRecords.use((records) =>
    records.recordUsageEntries !== undefined
      ? records.recordUsageEntries(runOfDir(runDir), [entry])
      : Effect.void,
  );

export const readUsageTotals = Effect.fn("UsageLedger.readTotals")(function* (runDir: string) {
  const run = runOfDir(runDir);
  return yield* RunRecords.use((records) =>
    records.usageTotals !== undefined ? records.usageTotals(run) : Effect.succeed([]),
  );
});

export const readUsage = Effect.fn("UsageLedger.read")(function* (runDir: string) {
  const run = runOfDir(runDir);
  const [rawEvents, totals] = yield* Effect.all([
    RunRecords.use((records) =>
      records.usageEvents !== undefined ? records.usageEvents(run) : Effect.succeed([]),
    ),
    RunRecords.use((records) =>
      records.usageTotals !== undefined ? records.usageTotals(run) : Effect.succeed([]),
    ),
  ]);
  const entries: Array<UsageEntry> = [];
  for (const raw of rawEvents) {
    const parsed = decodeUsage(raw);
    if (Option.isSome(parsed)) {
      entries.push(parsed.value);
    }
  }
  if (totals.length === 0) {
    return entries;
  }
  if (entries.length === 0) {
    return summaryEntriesOf(totals);
  }
  const rawByModel = new Map<
    string,
    {
      requests: number;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      reasoning: number;
    }
  >();
  for (const entry of entries) {
    if (entry.what !== "request") {
      continue;
    }
    const model = entry.model ?? "";
    const acc = rawByModel.get(model) ?? {
      requests: 0,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
    };
    acc.requests += entry.count ?? 1;
    acc.input += entry.input ?? 0;
    acc.output += entry.output ?? 0;
    acc.cacheRead += entry.cacheRead ?? 0;
    acc.cacheWrite += entry.cacheCreation ?? 0;
    acc.reasoning += entry.reasoning ?? 0;
    rawByModel.set(model, acc);
  }
  const prunedTotals: Array<UsageTotalRow> = [];
  for (const row of totals) {
    const raw = rawByModel.get(row.model);
    const remainder: UsageTotalRow =
      raw === undefined
        ? row
        : {
            ...row,
            requests: Math.max(0, row.requests - raw.requests),
            input_tokens: Math.max(0, row.input_tokens - raw.input),
            output_tokens: Math.max(0, row.output_tokens - raw.output),
            cache_read_tokens: Math.max(0, row.cache_read_tokens - raw.cacheRead),
            cache_write_tokens: Math.max(0, row.cache_write_tokens - raw.cacheWrite),
            reasoning_tokens: Math.max(0, row.reasoning_tokens - raw.reasoning),
          };
    if (
      remainder.requests > 0 ||
      remainder.input_tokens > 0 ||
      remainder.output_tokens > 0 ||
      remainder.cache_read_tokens > 0 ||
      remainder.cache_write_tokens > 0 ||
      remainder.reasoning_tokens > 0
    ) {
      prunedTotals.push(remainder);
    }
  }
  return prunedTotals.length > 0 ? [...summaryEntriesOf(prunedTotals), ...entries] : entries;
});

const STATE = "ledger.json";
const LedgerState = Schema.Struct({
  offsets: Schema.Record(Schema.String, Schema.Finite),
  sources: Schema.Array(Source),
});
const LedgerStateJson = Schema.fromJsonString(LedgerState);
const NEWLINE = 10;
const HEADS = 200;

const readState = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(file);
    return yield* Schema.decodeEffect(LedgerStateJson)(text);
  }).pipe(Effect.orElseSucceed(() => ({ offsets: {}, sources: [] })));

const headsOf = (cwd: string) =>
  shell("git", ["log", "--first-parent", "--format=%H %ct", "-n", String(HEADS)], cwd).pipe(
    Effect.map((ran) =>
      ran.code !== 0
        ? []
        : Arr.getSomes(
            Arr.map(Str.split(Str.trim(ran.stdout), "\n"), (line) => {
              const [sha, seconds] = Str.split(line, " ");
              return sha === undefined || seconds === undefined || sha === ""
                ? Option.none()
                : Option.some({ sha, ms: Number(seconds) * 1000 });
            }),
          ),
    ),
  );

const headAt = (heads: ReadonlyArray<{ readonly sha: string; readonly ms: number }>, ms: number) =>
  Number.isFinite(ms)
    ? Arr.findFirst(heads, (one) => one.ms <= ms).pipe(
        Option.map((one) => one.sha),
        Option.getOrNull,
      )
    : (heads[0]?.sha ?? null);

const launchAt = (launches: ReadonlyArray<Launched>, ms: number) =>
  Arr.findLast(launches, (one) => !Number.isFinite(ms) || (one.at ?? 0) <= ms).pipe(
    Option.orElse(() => Arr.head(launches)),
    Option.getOrUndefined,
  );

const personaChars = (deps: LedgerDeps, run: string, first: Launched | undefined) =>
  first === undefined
    ? Effect.succeed(null)
    : FileSystem.FileSystem.use((fs) =>
        fs.readFileString(`${launchDir(deps.dir, run)}/${stemOf(first)}.persona.md`),
      ).pipe(
        Effect.map((text) => Str.trimEnd(text).length),
        Effect.orElseSucceed(() => null),
      );

const readNew = (sources: ReadonlyArray<Source>, offsets: Readonly<Record<string, number>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const decoder = new TextDecoder();
    let moved = offsets;
    const readings: Array<Reading> = [];
    for (const source of sources) {
      const bytes = yield* fs.readFile(source.path).pipe(Effect.option);
      if (Option.isNone(bytes)) {
        continue;
      }
      const end = bytes.value.lastIndexOf(NEWLINE) + 1;
      // WARNING: a file shorter than what was read of it is a new file in its place.
      const from = (offsets[source.path] ?? 0) > end ? 0 : (offsets[source.path] ?? 0);
      if (end <= from) {
        continue;
      }
      readings.push(readSource(source, decoder.decode(bytes.value.subarray(from, end))));
      moved = Rec.set(moved, source.path, end);
    }
    return { readings, offsets: moved };
  });

export const recordFrom = Effect.fn("UsageLedger.recordFrom")(function* (
  deps: LedgerDeps,
  at: LedgerAt,
  agent: LedgerAgent,
  found: ReadonlyArray<Source>,
) {
  const fs = yield* FileSystem.FileSystem;
  const stateFile = `${agent.dir}/${STATE}`;
  const state = yield* readState(stateFile);
  const sources = Arr.dedupeWith([...state.sources, ...found], (a, b) => a.path === b.path);
  const { readings, offsets } = yield* readNew(sources, state.offsets);
  const launches = Arr.sortWith(
    Arr.filter(
      yield* readLaunches(at.run).pipe(Effect.orElseSucceed(() => [])),
      (one) => one.agent === at.agent,
    ),
    (one: Launched) => one.at ?? 0,
    Order.Number,
  );
  const heads = yield* headsOf(agent.cwd);
  const now = yield* nowIso;
  // WARNING: a reused agent's launch is given no persona of its own.
  const persona = yield* personaChars(
    deps,
    at.run,
    Option.getOrUndefined(Arr.findFirst(launches, (one) => !one.reused)),
  );
  const when = (ms: number) => (Number.isFinite(ms) ? isoAt(ms) : now);
  const stepAt = (ms: number) => launchAt(launches, ms)?.operation ?? at.step ?? "";
  const keys = { agent: at.agent };

  const read: Array<UsageEntry> = [];
  for (const reading of readings) {
    for (const one of reading.requests) {
      const launch = launchAt(launches, one.at);
      read.push({
        what: "request",
        ...keys,
        key: one.key,
        at: when(one.at),
        session: one.session,
        parent: one.parent,
        step: launch?.operation ?? at.step ?? "",
        harness: agent.harness,
        model: one.model ?? launch?.model ?? null,
        effort: launch?.effort ?? null,
        head: headAt(heads, one.at),
        input: one.input,
        cacheRead: one.cacheRead,
        cacheCreation: one.cacheCreation,
        output: one.output,
        reasoning: one.reasoning,
      });
    }
    for (const one of reading.events) {
      read.push({
        what: one.what,
        ...keys,
        key: one.key,
        at: when(one.at),
        session: one.session,
        parent: one.parent,
        step: stepAt(one.at),
        chars: one.chars,
      });
    }
    const own = new Set(
      Arr.map(
        Arr.filter([...reading.requests, ...reading.events], (one) => one.parent === null),
        (one) => one.session,
      ),
    );
    for (const session of own) {
      const seen = Arr.findFirst(reading.startup, (one) => one.session === session).pipe(
        Option.map((one) => one.startup),
        Option.getOrElse(() => {
          const none: Partial<Startup> = {};
          return none;
        }),
      );
      read.push({
        what: "session",
        ...keys,
        session,
        harness: agent.harness,
        recovery: at.heal === true,
        startup: {
          system: seen.system ?? null,
          persona,
          project: seen.project ?? null,
          tools: seen.tools ?? null,
          skills: seen.skills ?? null,
        },
      });
    }
  }
  // WARNING: a Heal's sessions may be recorded before it was known to be one; handled in-transaction against collie_run_usage_events.
  yield* RunRecords.use((records) =>
    records.recordUsageEntries !== undefined
      ? records.recordUsageEntries(at.run, read, at.heal === true ? at.agent : undefined)
      : Effect.void,
  );
  yield* fs.makeDirectory(agent.dir, { recursive: true });
  yield* fs.writeFileString(
    stateFile,
    yield* Schema.encodeEffect(LedgerStateJson)({ offsets, sources }),
  );
});

// WARNING: a failed read records nothing and fails nothing.
export const recordUsage = (
  deps: LedgerDeps & { readonly stateDir: string; readonly ports: CompactionPorts },
  at: LedgerAt,
) =>
  Effect.gen(function* () {
    const control = yield* readControl(deps.stateDir, at.agent);
    if (control === null) {
      return;
    }
    const records = deps.ports[control.harness]?.records;
    const found =
      records === undefined
        ? []
        : yield* records(readingContext(control, at.run)).pipe(Effect.orElseSucceed(() => []));
    yield* recordFrom(deps, at, control, found);
  }).pipe(Effect.ignore);
