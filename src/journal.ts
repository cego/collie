// WARNING: A half-written last line is skipped; an undecodable line elsewhere is corruption, not an interrupted append.
import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import { addressOf, linePrefixOf, RunRecords } from "./run-records";

export interface Journal<A> {
  readonly lines: Array<A>;
  readonly corrupt: number;
}

const textsOf = (raw: string) => Arr.filter(Str.split(raw, "\n"), (text) => Str.trim(text) !== "");

const DECODE_CHUNK = 256;

const decoders = new WeakMap<object, (text: string) => Option.Option<unknown>>();

const decoderOf = <A>(json: Schema.Codec<A, string, never, never>) => {
  // WARNING: each entry in decoders was stored under its own Schema.Codec<A, string> key.
  let decode = decoders.get(json) as ((text: string) => Option.Option<A>) | undefined;
  if (decode === undefined) {
    decode = Schema.decodeUnknownOption(json);
    decoders.set(json, decode);
  }
  return decode;
};

interface DecodedJournalCache {
  readonly lines: ReadonlyArray<unknown>;
  readonly corrupt: number;
  readonly trailingUndecodable: boolean;
}

// WARNING: RunRecords.lines returns the same immutable array reference while a held Run's journal is unchanged, so keying decoded records on that reference drops automatically on invalidation.
const decodedByLines = new WeakMap<ReadonlyArray<string>, WeakMap<object, DecodedJournalCache>>();

const decodeSync = <A>(
  texts: ReadonlyArray<string>,
  decode: (text: string) => Option.Option<A>,
) => {
  const lines: Array<A> = [];
  let corrupt = 0;
  let trailingUndecodable = false;
  const last = texts.length - 1;
  for (let i = 0; i < texts.length; i++) {
    const one = decode(texts[i]!);
    if (one._tag === "Some") {
      lines.push(one.value);
    } else if (i < last) {
      corrupt += 1;
    } else {
      trailingUndecodable = true;
    }
  }
  return { lines, corrupt, trailingUndecodable };
};

const decodeChunked = <A>(
  texts: ReadonlyArray<string>,
  decode: (text: string) => Option.Option<A>,
) => {
  if (texts.length <= DECODE_CHUNK) {
    return Effect.sync(() => decodeSync(texts, decode));
  }
  return Effect.gen(function* () {
    const lines: Array<A> = [];
    let corrupt = 0;
    let trailingUndecodable = false;
    const last = texts.length - 1;
    for (let i = 0; i < texts.length; i += DECODE_CHUNK) {
      const end = Math.min(i + DECODE_CHUNK, texts.length);
      for (let j = i; j < end; j++) {
        const one = decode(texts[j]!);
        if (one._tag === "Some") {
          lines.push(one.value);
        } else if (j < last) {
          corrupt += 1;
        } else {
          trailingUndecodable = true;
        }
      }
      if (end < texts.length) {
        yield* Effect.yieldNow;
      }
    }
    return { lines, corrupt, trailingUndecodable };
  });
};

const decodeBriefLines = <A>(
  texts: ReadonlyArray<string>,
  json: Schema.Codec<A, string, never, never>,
  decode: (text: string) => Option.Option<A>,
) =>
  Effect.gen(function* () {
    let bySchema = decodedByLines.get(texts);
    const hit = bySchema?.get(json);
    if (hit !== undefined) {
      // WARNING: hit was decoded and stored under the exact same `json` Schema.Codec<A, string> key.
      return hit.lines as ReadonlyArray<A>;
    }
    const prefix = linePrefixOf.get(texts);
    const prevHit = prefix === undefined ? undefined : decodedByLines.get(prefix)?.get(json);
    if (prevHit !== undefined && prefix !== undefined && texts.length > prefix.length) {
      const suffix = yield* decodeChunked(texts.slice(prefix.length), decode);
      const corrupt = prevHit.corrupt + (prevHit.trailingUndecodable ? 1 : 0) + suffix.corrupt;
      // WARNING: prevHit.lines was decoded and stored under the exact same `json` Schema.Codec<A, string> key.
      const combined: Array<A> = [...(prevHit.lines as ReadonlyArray<A>), ...suffix.lines];
      if (bySchema === undefined) {
        bySchema = new WeakMap();
        decodedByLines.set(texts, bySchema);
      }
      bySchema.set(json, {
        lines: combined,
        corrupt,
        trailingUndecodable: suffix.trailingUndecodable,
      });
      return combined;
    }
    const decoded = yield* decodeChunked(texts, decode);
    if (bySchema === undefined) {
      bySchema = new WeakMap();
      decodedByLines.set(texts, bySchema);
    }
    bySchema.set(json, {
      lines: decoded.lines,
      corrupt: decoded.corrupt,
      trailingUndecodable: decoded.trailingUndecodable,
    });
    return decoded.lines;
  });

const RAW_CACHE_LIMIT = 64;
const decodedByRaw = new WeakMap<
  object,
  Map<string, { readonly lines: ReadonlyArray<unknown>; readonly corrupt: number }>
>();

export const readJournalWhole = Effect.fn("Journal.readWhole")(function* <A>(
  file: string,
  json: Schema.Codec<A, string, never, never>,
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  let byRaw = decodedByRaw.get(json);
  const hit = byRaw?.get(raw);
  if (hit !== undefined) {
    // WARNING: hit was decoded and stored under the exact same `json` Schema.Codec<A, string> key.
    return { lines: hit.lines.slice() as Array<A>, corrupt: hit.corrupt };
  }
  const decoded = yield* decodeChunked(textsOf(raw), decoderOf(json));
  if (byRaw === undefined) {
    byRaw = new Map();
    decodedByRaw.set(json, byRaw);
  } else if (byRaw.size >= RAW_CACHE_LIMIT) {
    byRaw.delete(byRaw.keys().next().value!);
  }
  byRaw.set(raw, { lines: decoded.lines.slice(), corrupt: decoded.corrupt });
  return { lines: decoded.lines, corrupt: decoded.corrupt };
});

export const journalOf = <A>(raw: string, json: Schema.Codec<A, string, never, never>) => {
  const decoded = decodeSync(textsOf(raw), decoderOf(json));
  return { lines: decoded.lines, corrupt: decoded.corrupt };
};

export const readJournal = <A>(file: string, json: Schema.Codec<A, string, never, never>) =>
  readJournalWhole(file, json).pipe(Effect.map((journal) => journal.lines));

export const lastRunJournal = Effect.fn("Journal.lastRun")(function* <A>(
  at: RunJournal,
  json: Schema.Codec<A, string, never, never>,
  kinds: ReadonlyArray<string> | null,
) {
  const newest =
    (yield* RunRecords.use((records) => records.lastOf([at.run], at.name, kinds))).get(at.run) ??
    [];
  const decode = decoderOf(json);
  for (const line of newest) {
    const read = decode(line);
    if (Option.isSome(read)) {
      return read;
    }
  }
  return Option.none<A>();
});

export const appendJournal = Effect.fn("Journal.append")(function* <A>(
  file: string,
  json: Schema.Codec<A, string, never, never>,
  line: A,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(
    file,
    `${yield* Schema.encodeEffect(json)(line).pipe(Effect.orDie)}\n`,
    { flag: "a" },
  );
});

export interface RunJournal {
  readonly run: string;
  readonly name: string;
}

export const runJournal = (dir: string, path: string) => {
  const at = addressOf(dir);
  return { run: at.run, name: `${at.prefix}${path}` };
};

const textsAt = (at: RunJournal) => RunRecords.use((records) => records.lines(at.run, at.name));

export const readRunJournalWhole = Effect.fn("Journal.readRunWhole")(function* <A>(
  at: RunJournal,
  json: Schema.Codec<A, string, never, never>,
) {
  const texts = yield* textsAt(at);
  let bySchema = decodedByLines.get(texts);
  const hit = bySchema?.get(json);
  if (hit !== undefined) {
    // WARNING: hit was decoded and stored under the exact same `json` Schema.Codec<A, string> key.
    return { lines: hit.lines.slice() as Array<A>, corrupt: hit.corrupt };
  }
  const prefix = linePrefixOf.get(texts);
  const prevHit = prefix === undefined ? undefined : decodedByLines.get(prefix)?.get(json);
  if (prevHit !== undefined && prefix !== undefined && texts.length > prefix.length) {
    const suffix = yield* decodeChunked(texts.slice(prefix.length), decoderOf(json));
    const corrupt = prevHit.corrupt + (prevHit.trailingUndecodable ? 1 : 0) + suffix.corrupt;
    // WARNING: prevHit.lines was decoded and stored under the exact same `json` Schema.Codec<A, string> key.
    const combined: Array<A> = [...(prevHit.lines as ReadonlyArray<A>), ...suffix.lines];
    if (bySchema === undefined) {
      bySchema = new WeakMap();
      decodedByLines.set(texts, bySchema);
    }
    bySchema.set(json, {
      lines: combined.slice(),
      corrupt,
      trailingUndecodable: suffix.trailingUndecodable,
    });
    return { lines: combined, corrupt };
  }
  const decoded = yield* decodeChunked(texts, decoderOf(json));
  if (bySchema === undefined) {
    bySchema = new WeakMap();
    decodedByLines.set(texts, bySchema);
  }
  bySchema.set(json, {
    lines: decoded.lines.slice(),
    corrupt: decoded.corrupt,
    trailingUndecodable: decoded.trailingUndecodable,
  });
  return { lines: decoded.lines, corrupt: decoded.corrupt };
});

export const readRunJournal = <A>(at: RunJournal, json: Schema.Codec<A, string, never, never>) =>
  readRunJournalWhole(at, json).pipe(Effect.map((journal) => journal.lines));

export const readBriefsOf = Effect.fn("Journal.readBriefsOf")(function* <A>(
  runs: ReadonlyArray<string>,
  name: string,
  json: Schema.Codec<A, string, never, never>,
) {
  const decode = decoderOf(json);
  const briefs = yield* RunRecords.use((records) => records.briefsOf(runs, name));
  const out: Array<A> = [];
  for (const run of runs) {
    const raw = briefs.get(run);
    if (raw !== undefined) {
      const lines = yield* decodeBriefLines(raw, json, decode);
      for (const item of lines) {
        out.push(item);
      }
    }
  }
  return out;
});

export const readBriefsByRun = Effect.fn("Journal.readBriefsByRun")(function* <A>(
  runs: ReadonlyArray<string>,
  name: string,
  json: Schema.Codec<A, string, never, never>,
) {
  const decode = decoderOf(json);
  const briefs = yield* RunRecords.use((records) => records.briefsOf(runs, name));
  const out = new Map<string, ReadonlyArray<A>>();
  for (const run of runs) {
    const raw = briefs.get(run);
    if (raw !== undefined) {
      out.set(run, yield* decodeBriefLines(raw, json, decode));
    }
  }
  return out;
});

export const findLastRunJournal = Effect.fn("Journal.findLastRun")(function* <A>(
  at: RunJournal,
  json: Schema.Codec<A, string, never, never>,
  matches: (record: A) => boolean,
) {
  const lines = yield* textsAt(at);
  const hit = decodedByLines.get(lines)?.get(json);
  if (hit !== undefined) {
    for (let i = hit.lines.length - 1; i >= 0; i--) {
      // WARNING: hit was decoded and stored under the exact same `json` Schema.Codec<A, string> key.
      const record = hit.lines[i] as A;
      if (matches(record)) {
        return Option.some(record);
      }
    }
    return Option.none<A>();
  }
  const decode = decoderOf(json);
  for (let i = lines.length - 1; i >= 0; i--) {
    const read = decode(lines[i]!);
    if (read._tag === "Some" && matches(read.value)) {
      return read;
    }
    if (i > 0 && ((lines.length - i) & (DECODE_CHUNK - 1)) === 0) {
      yield* Effect.yieldNow;
    }
  }
  return Option.none<A>();
});

export const appendRunJournal = Effect.fn("Journal.appendRun")(function* <A>(
  at: RunJournal,
  json: Schema.Codec<A, string, never, never>,
  line: A,
) {
  const text = yield* Schema.encodeEffect(json)(line).pipe(Effect.orDie);
  yield* RunRecords.use((records) => records.append(at.run, at.name, [text]));
});

export const appendRunJournalMany = Effect.fn("Journal.appendRunMany")(function* <A>(
  at: RunJournal,
  json: Schema.Codec<A, string, never, never>,
  lines: ReadonlyArray<A>,
) {
  if (lines.length === 0) {
    return;
  }
  const encode = Schema.encodeEffect(json);
  const texts = yield* Effect.forEach(lines, (line) => encode(line).pipe(Effect.orDie));
  yield* RunRecords.use((records) => records.append(at.run, at.name, texts));
});
