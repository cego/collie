// WARNING: a send is not a receipt: an item stays pending until the conversation itself says otherwise.
import * as Arr from "effect/Array";
import { Effect, FileSystem, Path, Schema, Semaphore, flow, Result } from "effect";
import { Escalation, NEWS_BATCH, NewsReceipt, Significance, newsItemText } from "./board-model";
import type { NewsBatch } from "./board-model";
import { appendJournal, readJournal } from "./journal";
import { herdDir } from "./steering";
import { nowIso } from "./time";

export const KEEP = 200;

export const NATIVE = "native";

export const NewsItem = Schema.Struct({
  escalation: Schema.optionalKey(Escalation),
  key: Schema.String,
  run: Schema.String,
  text: Schema.String,
  at: Schema.String,
  // WARNING: items written before significance existed decode as routine.
  significance: Significance.pipe(Schema.withDecodingDefaultKey(Effect.succeed("routine"))),
});
export type Item = Schema.Schema.Type<typeof NewsItem>;

const LineSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("item"), ...NewsItem.fields }),
  // WARNING: read is the only receipt that counts; uncertain is kept, not retried, since a repeated ambiguous delivery is the same news twice.
  Schema.Struct({
    kind: NewsReceipt,
    key: Schema.String,
    conversation: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(NATIVE))),
    at: Schema.String,
    note: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("superseded"), key: Schema.String, at: Schema.String }),
]);
type Line = Schema.Schema.Type<typeof LineSchema>;
const LineJson = Schema.fromJsonString(LineSchema);

export const newsPath = Effect.fn("News.path")(function* (stateDir: string, key: string) {
  const path = yield* Path.Path;
  return path.join(yield* herdDir(stateDir, key), "news.jsonl");
});

export const NEWS_TRAIL = 50;

export const newsTrail = Effect.fn("News.trail")(function* (stateDir: string, key: string) {
  const path = yield* Path.Path;
  return path.join(yield* herdDir(stateDir, key), "news");
});

export const read = (file: string) =>
  readJournal(file, LineJson).pipe(Effect.orElseSucceed(() => []));

export type Batch = typeof NewsBatch.Type;

// WARNING: a sent item stays pending: a transport accepting it is not a conversation receiving it.
export function pending(lines: ReadonlyArray<Line>, conversation = NATIVE, bound = NEWS_BATCH) {
  const all = Arr.map(
    Arr.filter(live(lines), (entry) => !entry.read.has(conversation)),
    (entry) => entry.item,
  );
  const asked = Arr.filter(all, (item) => (item.escalation?.options.length ?? 0) > 0);
  const news = Arr.filter(all, (item) => (item.escalation?.options.length ?? 0) === 0);
  const keptAsked = asked.length > bound ? asked.slice(-bound) : asked;
  const keptNews = news.length > bound ? news.slice(-bound) : news;
  const keptKeys = new Set([...keptAsked, ...keptNews]);
  const kept = Arr.filter(all, (item) => keptKeys.has(item));
  return { items: kept, omitted: all.length - kept.length };
}

interface Entry {
  readonly item: Item;
  readonly read: Set<string>;
  readonly uncertain: Set<string>;
}

function live(lines: ReadonlyArray<Line>) {
  const entries = new Map<string, Entry>();
  for (const line of lines) {
    if (line.kind === "item") {
      const { kind: _, ...item } = line;
      entries.delete(line.key);
      entries.set(line.key, { item, read: new Set(), uncertain: new Set() });
      continue;
    }
    const entry = entries.get(line.key);
    if (entry === undefined) {
      continue;
    }
    if (line.kind === "superseded") {
      entries.delete(line.key);
    } else if (line.kind === "read") {
      entry.read.add(line.conversation);
    } else if (line.kind === "uncertain") {
      entry.uncertain.add(line.conversation);
    }
  }
  return [...entries.values()];
}

export function retired(lines: ReadonlyArray<Line>) {
  const alive = new Set(Arr.map(live(lines), (entry) => entry.item.key));
  return new Set(
    Arr.flatMap(lines, (line) =>
      line.kind === "superseded" && !alive.has(line.key) ? [line.key] : [],
    ),
  );
}

export function uncertain(lines: ReadonlyArray<Line>, conversation = NATIVE) {
  return Arr.flatMap(live(lines), (entry) =>
    entry.uncertain.has(conversation) && !entry.read.has(conversation) ? [entry.item.key] : [],
  );
}

const fileLocks = new Map<string, Semaphore.Semaphore>();
const lockFor = (file: string) => {
  let lock = fileLocks.get(file);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    fileLocks.set(file, lock);
  }
  return lock;
};
let trimSeq = 0;

// WARNING: deduplicated here too, since a restart re-noticing a halt must not queue it twice.
export const append = Effect.fn("News.append")(function* (
  file: string,
  item: Omit<Item, "at" | "significance"> & { readonly significance?: Significance },
) {
  return yield* lockFor(file).withPermits(1)(
    Effect.gen(function* () {
      const lines = yield* read(file);
      if (Arr.some(live(lines), (known) => known.item.key === item.key)) {
        return false;
      }
      yield* appendJournal(file, LineJson, {
        kind: "item",
        significance: "routine",
        ...item,
        at: yield* nowIso,
      }).pipe(Effect.orDie);
      yield* trim(file);
      return true;
    }),
  );
});

export const settle = Effect.fn("News.settle")(function* (
  file: string,
  key: string,
  as: typeof NewsReceipt.Type,
  conversation: string,
  note?: string,
) {
  yield* lockFor(file).withPermits(1)(
    Effect.gen(function* () {
      const at = yield* nowIso;
      const line: Line =
        note === undefined
          ? { kind: as, key, conversation, at }
          : { kind: as, key, conversation, at, note };
      yield* appendJournal(file, LineJson, line).pipe(Effect.orDie);
    }),
  );
});

export const supersede = Effect.fn("News.supersede")(function* (
  file: string,
  holds: (item: Item) => boolean,
) {
  return yield* lockFor(file).withPermits(1)(
    Effect.gen(function* () {
      const gone = Arr.filter(live(yield* read(file)), (entry) => !holds(entry.item));
      for (const { item } of gone) {
        yield* appendJournal(file, LineJson, {
          kind: "superseded",
          key: item.key,
          at: yield* nowIso,
        }).pipe(Effect.orDie);
      }
      return gone.length;
    }),
  );
});

const trim = Effect.fn("News.trim")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const lines = yield* read(file);
  if (lines.length <= KEEP) {
    return;
  }
  const alive = new Set(Arr.map(live(lines), (entry) => entry.item.key));
  const cutoff = lines.length - KEEP;
  const kept = Arr.filter(lines, (line, index) => index >= cutoff || alive.has(line.key));
  if (kept.length >= lines.length) {
    return;
  }
  const encode = flow(Schema.encodeResult(LineJson), Result.getOrThrow);
  trimSeq += 1;
  const tmp = `${file}.${process.pid}.${trimSeq}.tmp`;
  yield* fs.writeFileString(
    tmp,
    Arr.join(
      Arr.map(kept, (line) => `${encode(line)}\n`),
      "",
    ),
  );
  yield* fs.rename(tmp, file);
});

export function asText(batch: Batch) {
  if (batch.items.length === 0) {
    return "Nothing has happened that you have not seen.";
  }
  return Arr.join(
    [
      ...Arr.map(batch.items, (item) => `- ${newsItemText(item)}`),
      ...(batch.omitted > 0
        ? [`- (${batch.omitted} older item(s) not listed here; they are still waiting)`]
        : []),
    ],
    "\n",
  );
}
