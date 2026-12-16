import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Database } from "bun:sqlite";
import { Effect, FileSystem, Result, Schema, flow } from "effect";
import { decodeBlob } from "./blob-codec";
import { withinCaps } from "./own-words-model";
import type { OwnMessage, OwnSource, OwnStore, OwnWords } from "./own-words-model";
import { redact } from "./redact";
import { epochMs, isoAt } from "./time";
import { isJsonObject, isString } from "./schema";
import type { JsonObject } from "./schema";

type Json = Schema.Json;
const isJsonArray = Schema.is(Schema.Array(Schema.Json));

export interface OwnPlaces {
  readonly home: string;
  readonly stateDir: string;
}

export const SESSION_STORES = [
  ".claude/projects",
  ".claude/history.jsonl",
  ".codex/sessions",
  ".codex/history.jsonl",
  ".pi/agent/sessions",
  ".local/share/opencode",
  ".gemini/antigravity-cli/brain",
];

export const SESSIONS_CLOSED =
  "holds the human's sessions, which only their click on Desktop's \"Read my messages\" reads";

export interface SessionCall {
  readonly cwd: string;
  readonly path?: string | undefined;
  readonly root?: string | undefined;
  readonly command?: string | undefined;
}

// WARNING: Pi runs this source without Effect, so it may use nothing from outside it.
/* oxlint-disable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string -- Pi runs this source without Effect. */
export function sessionStoreReached(
  stores: ReadonlyArray<string>,
  home: string,
  io: {
    readonly realpath: (path: string) => string;
    readonly resolve: (...paths: ReadonlyArray<string>) => string;
  },
  call: SessionCall,
) {
  const full = (path: string) =>
    io.resolve(call.cwd, path === "~" || path.startsWith("~/") ? home + path.slice(1) : path);
  const real = (path: string) => {
    const tail: Array<string> = [];
    for (let at = path; at.length > 1; at = io.resolve(at, "..")) {
      try {
        return io.resolve(io.realpath(at), ...tail);
      } catch {
        tail.unshift(at.slice(at.lastIndexOf("/") + 1));
      }
    }
    return path;
  };
  const under = (path: string, top: string) =>
    path === top || path.startsWith(top.endsWith("/") ? top : `${top}/`);
  const places = (path: string) => [full(path), real(full(path))];
  const command = call.command?.replaceAll(/\/(\.\/)+/g, "/").replaceAll(/\/{2,}/g, "/");
  return stores.find((store) => {
    const tops = [`${home}/${store}`, real(`${home}/${store}`)];
    const inside = (path: string | undefined) =>
      path !== undefined && places(path).some((one) => tops.some((top) => under(one, top)));
    const above = (path: string | undefined) =>
      path !== undefined && places(path).some((one) => tops.some((top) => under(top, one)));
    return inside(call.path) || inside(call.root) || above(call.root) || !!command?.includes(store);
  });
}
/* oxlint-enable effecttsgo/prefer-effect-array, effecttsgo/prefer-effect-string */

const DAYS = 90;
const MOST_IN_ONE = 1000;
const DELIVERY = "collie-delivery:";

interface Said {
  readonly at: string;
  readonly text: string;
}

interface Session {
  readonly ids: ReadonlyArray<string>;
  readonly cwd: string | null;
  readonly said: ReadonlyArray<Said>;
  readonly delivered: boolean;
}

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
const recordsOf = (text: string, types?: ReadonlySet<string>) => {
  const records: Array<JsonObject> = [];
  const lines = Str.split(text, "\n");
  for (const [index, line] of Arr.map(Arr.dropRight(lines, 1), (line, i) => [i, line] as const)) {
    if (Str.trim(line) === "") {
      continue;
    }
    const record = pipe(decodeLine(line), Option.filter(isJsonObject), Option.getOrUndefined);
    const type = record?.["type"];
    if (record === undefined || (types !== undefined && !(isString(type) && types.has(type)))) {
      return record === undefined
        ? `line ${index + 1} is not a record`
        : `line ${index + 1} is of type ${isString(type) ? type : "none"}, which it does not know`;
    }
    records.push(record);
  }
  return records;
};

const CLAUDE_TYPES = new Set([
  "user",
  "assistant",
  "system",
  "attachment",
  "progress",
  "summary",
  "file-history-snapshot",
  "file-history-delta",
  "last-prompt",
  "continued-in",
  "content-replacement",
  "api-request-shape",
  "api-request-blob",
  "api-request",
  "fork-context-ref",
  "frame-link",
  "custom-title",
  "ended-by-model",
  "ai-title",
  "tag",
  "relocated",
  "agent-name",
  "agent-color",
  "agent-setting",
  "pr-link",
  "artifact-comment-monitor",
  "artifact-autoreact-ledger",
  "bridge-session",
  "history-suppression",
  "attribution-snapshot",
  "mode",
  "permission-mode",
  "isolation-latch",
  "dev-mods",
  "memory-mode",
  "atis-latch",
  "worktree-state",
  "cost-state",
  "queue-operation",
  "observer-ref",
  "marble-origami-commit",
  "marble-origami-snapshot",
  "speculation-accept",
]);
const CODEX_TYPES = new Set([
  "session_meta",
  "response_item",
  "event_msg",
  "turn_context",
  "compacted",
]);
const PI_TYPES = new Set([
  "session",
  "message",
  "model_change",
  "thinking_level_change",
  "usage",
  "compaction",
  "context_edit",
  "branch_summary",
  "custom",
  "custom_message",
  "label",
  "session_info",
]);
const ANTIGRAVITY_TYPES = new Set([
  "USER_INPUT",
  "PLANNER_RESPONSE",
  "GENERIC",
  "SYSTEM_MESSAGE",
  "ERROR_MESSAGE",
  "CHECKPOINT",
]);
const objectAt = (value: Json | undefined, key: string) => {
  const found = isJsonObject(value) ? value[key] : undefined;
  return isJsonObject(found) ? found : undefined;
};
const stringAt = (value: Json | undefined, key: string) => {
  const found = isJsonObject(value) ? value[key] : undefined;
  return isString(found) ? found : undefined;
};

const injected = (text: string) =>
  /^<[a-z][\w-]*>/.test(text) ||
  pipe(text, Str.startsWith("Caveat: ")) ||
  pipe(text, Str.startsWith("[Request interrupted")) ||
  pipe(text, Str.startsWith("# AGENTS.md instructions"));

const withoutReminders = (text: string) =>
  Str.trim(pipe(text, Str.replaceAll(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")));

const typedText = (content: Json | undefined, kind: string) => {
  if (isString(content)) {
    return content;
  }
  if (!isJsonArray(content)) {
    return undefined;
  }
  const types = Arr.map(content, (block) => stringAt(block, "type"));
  if (!Arr.every(types, (type) => type === kind || type === "image")) {
    return undefined;
  }
  const texts = Arr.filter(
    Arr.map(content, (block) => stringAt(block, "text")),
    isString,
  );
  return texts.length === 0 ? undefined : Arr.join(texts, "\n");
};

const claudeSession = (records: ReadonlyArray<JsonObject>, stem: string) => {
  let cwd: string | null = null;
  let delivered = false;
  const said: Array<Said> = [];
  for (const line of records) {
    if (line["type"] !== "user") {
      continue;
    }
    cwd = stringAt(line, "cwd") ?? cwd;
    const raw = typedText(objectAt(line, "message")?.["content"], "text");
    if (raw === undefined) {
      continue;
    }
    delivered ||= pipe(raw, Str.includes(DELIVERY));
    const kind = stringAt(objectAt(line, "origin"), "kind");
    if (
      line["isMeta"] === true ||
      line["isCompactSummary"] === true ||
      line["isVisibleInTranscriptOnly"] === true ||
      line["isSidechain"] === true ||
      (kind !== undefined && kind !== "human")
    ) {
      continue;
    }
    const typed = withoutReminders(raw);
    const at = stringAt(line, "timestamp");
    if (typed !== "" && !injected(typed) && at !== undefined) {
      said.push({ at, text: typed });
    }
  }
  return { ids: [stem], cwd, said, delivered };
};

const codexSession = (records: ReadonlyArray<JsonObject>) => {
  let ids: ReadonlyArray<string> = [];
  let cwd: string | null = null;
  let spawned = false;
  let delivered = false;
  const said: Array<Said> = [];
  for (const line of records) {
    const payload = objectAt(line, "payload");
    if (line["type"] === "session_meta") {
      ids = Arr.filter([stringAt(payload, "id"), stringAt(payload, "session_id")], isString);
      cwd = stringAt(payload, "cwd") ?? cwd;
      spawned = objectAt(payload, "source")?.["subagent"] !== undefined;
      continue;
    }
    if (line["type"] !== "response_item") {
      continue;
    }
    if (stringAt(payload, "type") !== "message" || stringAt(payload, "role") !== "user") {
      continue;
    }
    const at = stringAt(line, "timestamp");
    const content = payload?.["content"];
    for (const block of isJsonArray(content) ? content : []) {
      const raw = stringAt(block, "type") === "input_text" ? stringAt(block, "text") : undefined;
      if (raw === undefined) {
        continue;
      }
      delivered ||= pipe(raw, Str.includes(DELIVERY));
      const typed = Str.trim(raw);
      if (typed !== "" && !injected(typed) && at !== undefined) {
        said.push({ at, text: typed });
      }
    }
  }
  return { ids, cwd, said: spawned ? [] : said, delivered };
};

const piSession = (records: ReadonlyArray<JsonObject>) => {
  let ids: ReadonlyArray<string> = [];
  let cwd: string | null = null;
  let delivered = false;
  const said: Array<Said> = [];
  for (const line of records) {
    if (line["type"] === "session") {
      ids = Arr.filter([stringAt(line, "id")], isString);
      cwd = stringAt(line, "cwd") ?? cwd;
      continue;
    }
    const message = objectAt(line, "message");
    if (line["type"] !== "message" || stringAt(message, "role") !== "user") {
      continue;
    }
    const raw = typedText(message?.["content"], "text");
    if (raw === undefined) {
      continue;
    }
    delivered ||= pipe(raw, Str.includes(DELIVERY));
    const typed = Str.trim(raw);
    const at = stringAt(line, "timestamp");
    if (typed !== "" && !injected(typed) && at !== undefined) {
      said.push({ at, text: typed });
    }
  }
  return { ids, cwd, said, delivered };
};

const unwrapUserRequest = (text: string) =>
  Str.trim(
    pipe(text, Str.replace(/^<USER_REQUEST>\s*/, ""), Str.replace(/\s*<\/USER_REQUEST>$/, "")),
  );

const antigravitySession = (records: ReadonlyArray<JsonObject>, sessionId: string) => {
  let delivered = false;
  const said: Array<Said> = [];
  for (const line of records) {
    if (line["type"] !== "USER_INPUT" || line["source"] !== "USER_EXPLICIT") {
      continue;
    }
    const raw = stringAt(line, "content");
    if (raw === undefined) {
      continue;
    }
    delivered ||= pipe(raw, Str.includes(DELIVERY));
    const typed = unwrapUserRequest(raw);
    const at = stringAt(line, "created_at");
    if (typed !== "" && !injected(typed) && at !== undefined) {
      said.push({ at, text: typed });
    }
  }
  return { ids: [sessionId], cwd: null, said, delivered };
};

const OpenCodeRow = Schema.Struct({
  session: Schema.String,
  parent: Schema.NullOr(Schema.String),
  directory: Schema.String,
  at: Schema.Finite,
  part: Schema.String,
});
const decodeRows = flow(Schema.decodeUnknownResult(Schema.Array(OpenCodeRow)), Result.getOrThrow);
const decodeSessions = flow(
  Schema.decodeUnknownResult(Schema.Array(Schema.Struct({ session: Schema.String }))),
  Result.getOrThrow,
);
const decodeTrailLines = flow(
  Schema.decodeUnknownResult(
    Schema.Array(
      Schema.Struct({
        run: Schema.String,
        line: Schema.Union([Schema.String, Schema.Uint8Array]),
      }),
    ),
  ),
  Result.getOrThrow,
);
const decodePlacings = flow(
  Schema.decodeUnknownResult(
    Schema.Array(Schema.Struct({ run: Schema.String, placing: Schema.String })),
  ),
  Result.getOrThrow,
);
const decodeCount = flow(
  Schema.decodeUnknownResult(Schema.Struct({ n: Schema.Finite })),
  Result.getOrThrow,
);

// WARNING: a missing table or column makes the whole store unreadable.
const openCodeStore = (file: string, since: number | null) =>
  Effect.try({
    try: () => {
      const db = new Database(file, { readonly: true });
      try {
        const hasV2 =
          db
            .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'")
            .get() !== null &&
          db
            .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_message'")
            .get() !== null;
        if (hasV2) {
          const count = decodeCount(db.query("SELECT count(*) AS n FROM session_v2").get()).n;
          if (since === null) {
            return { count, sessions: [] };
          }
          const collies = new Set(
            Arr.map(
              decodeSessions(
                db
                  .query(
                    `SELECT DISTINCT session_id AS session
                     FROM session_message
                     WHERE type = 'user'
                       AND instr(json_extract(data, '$.text'), ?) > 0`,
                  )
                  .all(DELIVERY),
              ),
              (row) => row.session,
            ),
          );
          const rows = decodeRows(
            db
              .query(
                `SELECT s.id AS session, s.parent_id AS parent, s.directory AS directory,
                        m.time_created AS at, m.data AS part
                 FROM session_message m JOIN session_v2 s ON s.id = m.session_id
                 WHERE m.type = 'user' AND m.time_created >= ?
                 ORDER BY m.time_created, m.seq, m.id`,
              )
              .all(since),
          );
          const sessions = Arr.map(Rec.values(Arr.groupBy(rows, (row) => row.session)), (parts) => {
            const said: Array<Said> = [];
            for (const row of parts) {
              const part = pipe(decodeLine(row.part), Option.getOrUndefined);
              const raw = stringAt(part, "text");
              if (raw === undefined) {
                continue;
              }
              const typed = Str.trim(raw);
              if (typed !== "" && !injected(typed)) {
                said.push({ at: isoAt(row.at), text: typed });
              }
            }
            const first = parts[0];
            return {
              ids: [first.session],
              cwd: first.directory,
              said: first.parent === null ? said : [],
              delivered: collies.has(first.session),
            };
          });
          return { count, sessions };
        }
        const count = decodeCount(db.query("SELECT count(*) AS n FROM session").get()).n;
        if (since === null) {
          return { count, sessions: [] };
        }
        const collies = new Set(
          Arr.map(
            decodeSessions(
              db
                .query(
                  `SELECT DISTINCT m.session_id AS session
                   FROM part p JOIN message m ON m.id = p.message_id
                   WHERE json_extract(m.data, '$.role') = 'user'
                     AND instr(json_extract(p.data, '$.text'), ?) > 0`,
                )
                .all(DELIVERY),
            ),
            (row) => row.session,
          ),
        );
        const rows = decodeRows(
          db
            .query(
              `SELECT s.id AS session, s.parent_id AS parent, s.directory AS directory,
                      m.time_created AS at, p.data AS part
               FROM part p JOIN message m ON m.id = p.message_id JOIN session s ON s.id = m.session_id
               WHERE json_extract(m.data, '$.role') = 'user' AND m.time_created >= ?
               ORDER BY m.time_created, p.id`,
            )
            .all(since),
        );
        const sessions = Arr.map(Rec.values(Arr.groupBy(rows, (row) => row.session)), (parts) => {
          const said: Array<Said> = [];
          for (const row of parts) {
            const part = pipe(decodeLine(row.part), Option.getOrUndefined);
            const raw = stringAt(part, "type") === "text" ? stringAt(part, "text") : undefined;
            if (raw === undefined) {
              continue;
            }
            const typed = Str.trim(raw);
            if (isJsonObject(part) && part["synthetic"] === true) {
              continue;
            }
            if (typed !== "" && !injected(typed)) {
              said.push({ at: isoAt(row.at), text: typed });
            }
          }
          const first = parts[0];
          return {
            ids: [first.session],
            cwd: first.directory,
            said: first.parent === null ? said : [],
            delivered: collies.has(first.session),
          };
        });
        return { count, sessions };
      } finally {
        db.close();
      }
    },
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

interface FileStore {
  readonly source: OwnSource;
  readonly root: string;
  readonly isSession: (relative: string) => boolean;
  readonly types: ReadonlySet<string>;
  readonly read: (records: ReadonlyArray<JsonObject>, relative: string) => Session;
}

const fileStores: (home: string) => ReadonlyArray<FileStore> = (home) => [
  {
    source: "claude-code",
    root: `${home}/.claude/projects`,
    // WARNING: a session's subagents sit in a folder beside it and are not sessions.
    isSession: (relative) => /^[^/]+\/[^/]+\.jsonl$/.test(relative),
    types: CLAUDE_TYPES,
    read: (records, relative) =>
      claudeSession(
        records,
        pipe(relative, Str.split("/"), Arr.lastNonEmpty, Str.replace(/\.jsonl$/, "")),
      ),
  },
  {
    source: "codex",
    root: `${home}/.codex/sessions`,
    isSession: (relative) => /(^|\/)rollout-[^/]*\.jsonl$/.test(relative),
    types: CODEX_TYPES,
    read: codexSession,
  },
  {
    source: "pi",
    root: `${home}/.pi/agent/sessions`,
    isSession: (relative) => /^[^/]+\/[^/]+\.jsonl$/.test(relative),
    types: PI_TYPES,
    read: piSession,
  },
  {
    source: "antigravity",
    root: `${home}/.gemini/antigravity-cli/brain`,
    isSession: (relative) => /^[^/]+\/\.system_generated\/logs\/transcript\.jsonl$/.test(relative),
    types: ANTIGRAVITY_TYPES,
    read: (records, relative) =>
      antigravitySession(records, Str.split(relative, "/")[0] ?? relative),
  },
];

const openCodeFile = (home: string) => `${home}/.local/share/opencode/opencode.db`;

const recordedAgentSessions = Effect.fn("OwnWords.recordedAgentSessions")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = `${stateDir}/host.db`;
  if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) {
    return new Set<string>();
  }
  return yield* Effect.try(() => {
    const db = new Database(file, { readonly: true });
    try {
      return new Set(
        Arr.map(
          decodeSessions(
            db
              .query(
                "SELECT json_extract(record, '$.agentSession.value') AS session FROM collie_launches WHERE session IS NOT NULL",
              )
              .all(),
          ),
          (one) => one.session,
        ),
      );
    } finally {
      db.close();
    }
  }).pipe(Effect.orElseSucceed(() => new Set<string>()));
});

const HUMAN_DOORS = new Set(["desktop", "cli-tty", "board"]);

const isHuman = (line: JsonObject) => {
  const actor = objectAt(line, "actor");
  const origin = stringAt(actor, "origin");
  return origin === "chat" ? stringAt(actor, "said") !== undefined : HUMAN_DOORS.has(origin ?? "");
};

const startedWords = Effect.fn("OwnWords.startedWords")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = `${stateDir}/host.db`;
  if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) {
    return new Map<string, string>();
  }
  return yield* Effect.try({
    try: () => {
      const db = new Database(file, { readonly: true });
      try {
        const started = new Map<string, string>();
        for (const { run, placing } of decodePlacings(
          db.query("SELECT run, placing FROM collie_runs WHERE placing IS NOT NULL").all(),
        )) {
          const by = objectAt(pipe(decodeLine(placing), Option.getOrUndefined), "started");
          const words = stringAt(by, "words");
          if (words !== undefined && stringAt(by, "door") !== "chat") {
            started.set(run, words);
          }
        }
        return started;
      } finally {
        db.close();
      }
    },
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
});

const typedIn = (line: JsonObject, started: ReadonlyMap<string, string>, run: string) => {
  const asked = objectAt(line, "asked");
  return (
    stringAt(objectAt(line, "actor"), "said") ??
    (line["operation"] === "start"
      ? started.get(run)
      : line["operation"] === "answer"
        ? stringAt(objectAt(line, "result"), "value")
        : (stringAt(asked, "text") ?? stringAt(asked, "reason") ?? stringAt(asked, "note")))
  );
};

class Unread {
  private count = 0;
  private first: string | undefined;
  add(which: string, why: string) {
    this.count += 1;
    this.first ??= `${which}: ${why}`;
  }
  said() {
    return this.first === undefined ? {} : { unread: this.count, why: this.first };
  }
}

const collieWords = Effect.fn("OwnWords.collie")(function* (stateDir: string, reading: boolean) {
  const trails = yield* Effect.try({
    try: () => {
      const db = new Database(`${stateDir}/host.db`, {
        readonly: true,
        create: false,
      });
      try {
        const hasBlobs =
          db
            .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'collie_run_blobs'")
            .get() !== null;
        const query = hasBlobs
          ? "SELECT l.run, COALESCE(b.body, l.line) AS line FROM collie_run_lines l LEFT JOIN collie_run_blobs b ON b.run = l.run AND b.journal = l.journal AND b.seq = l.seq WHERE l.journal = ? ORDER BY l.run, l.seq"
          : "SELECT run, line FROM collie_run_lines WHERE journal = ? ORDER BY run, seq";
        const byRun = new Map<string, Array<string>>();
        for (const { run, line } of decodeTrailLines(db.query(query).all("operations.jsonl"))) {
          const trail = byRun.get(run);
          const text = decodeBlob(line);
          if (trail === undefined) {
            byRun.set(run, [text]);
          } else {
            trail.push(text);
          }
        }
        return byRun;
      } finally {
        db.close();
      }
    },
    catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  const started = reading ? yield* startedWords(stateDir) : new Map<string, string>();
  const words: Array<OwnMessage> = [];
  const unread = new Unread();
  let entries = 0;
  for (const [run, trail] of trails) {
    const records = recordsOf(`${Arr.join(trail, "\n")}\n`);
    if (isString(records)) {
      unread.add(run, records);
      continue;
    }
    const lines = Arr.filter(records, isHuman);
    entries += lines.length;
    if (!reading) {
      continue;
    }
    const seen = new Set<string>();
    for (const line of lines) {
      const text = typedIn(line, started, run);
      const at = stringAt(line, "at");
      const typed = text === undefined ? "" : Str.trim(text);
      if (typed === "" || at === undefined || seen.has(typed)) {
        continue;
      }
      seen.add(typed);
      words.push({ source: "collie", at, cwd: null, text: typed, run });
    }
  }
  return { entries, words, unread: unread.said() };
});

interface Gathered {
  readonly stores: ReadonlyArray<OwnStore>;
  readonly messages: ReadonlyArray<OwnMessage>;
  readonly skipped: number;
}

const notThere: (source: OwnSource, where: string) => OwnStore = (source, where) => ({
  source,
  where,
  found: "missing",
  sessions: 0,
});

const gather = Effect.fn("OwnWords.gather")(function* (places: OwnPlaces, since: number | null) {
  const fs = yield* FileSystem.FileSystem;
  const recorded =
    since === null ? new Set<string>() : yield* recordedAgentSessions(places.stateDir);
  const stores: Array<OwnStore> = [];
  const messages: Array<OwnMessage> = [];
  let skipped = 0;
  const take = (source: OwnSource, session: Session, ids: ReadonlyArray<string>) => {
    if (session.delivered || Arr.some(ids, (id) => recorded.has(id))) {
      skipped += 1;
      return;
    }
    for (const { at, text } of session.said) {
      if (since === null || epochMs(at) >= since) {
        messages.push({ source, at, cwd: session.cwd, text });
      }
    }
  };

  for (const store of fileStores(places.home)) {
    if (!(yield* fs.exists(store.root).pipe(Effect.orElseSucceed(() => false)))) {
      stores.push(notThere(store.source, store.root));
      continue;
    }
    const listed = yield* fs.readDirectory(store.root, { recursive: true }).pipe(Effect.result);
    if (listed._tag === "Failure") {
      stores.push({
        ...notThere(store.source, store.root),
        found: "unreadable",
        why: String(listed.failure),
      });
      continue;
    }
    const files = Arr.filter(listed.success, store.isSession);
    const unread = new Unread();
    for (const relative of since === null ? [] : files) {
      const path = `${store.root}/${relative}`;
      const modified = yield* fs.stat(path).pipe(
        Effect.map((info) => Option.getOrUndefined(info.mtime)),
        Effect.orElseSucceed(() => undefined),
      );
      if (modified !== undefined && since !== null && modified.getTime() < since) {
        continue;
      }
      const text = yield* fs.readFileString(path).pipe(Effect.result);
      const records =
        text._tag === "Failure" ? String(text.failure) : recordsOf(text.success, store.types);
      if (isString(records)) {
        unread.add(relative, records);
        continue;
      }
      const session = store.read(records, relative);
      take(store.source, session, [...session.ids, path]);
    }
    stores.push({
      source: store.source,
      where: store.root,
      found: "read",
      sessions: files.length,
      ...unread.said(),
    });
  }

  const openCode = openCodeFile(places.home);
  if (!(yield* fs.exists(openCode).pipe(Effect.orElseSucceed(() => false)))) {
    stores.push(notThere("opencode", openCode));
  } else {
    const read = yield* openCodeStore(openCode, since).pipe(Effect.result);
    if (read._tag === "Failure") {
      stores.push({
        ...notThere("opencode", openCode),
        found: "unreadable",
        why: read.failure,
      });
    } else {
      stores.push({
        source: "opencode",
        where: openCode,
        found: "read",
        sessions: read.success.count,
      });
      for (const session of read.success.sessions) {
        take("opencode", session, session.ids);
      }
    }
  }

  const runs = `${places.stateDir}/host.db`;
  const collie = yield* collieWords(places.stateDir, since !== null).pipe(Effect.result);
  if (collie._tag === "Failure") {
    stores.push(
      (yield* fs.exists(runs).pipe(Effect.orElseSucceed(() => false)))
        ? {
            ...notThere("collie", runs),
            found: "unreadable",
            why: String(collie.failure),
          }
        : notThere("collie", runs),
    );
  } else {
    stores.push({
      source: "collie",
      where: runs,
      found: "read",
      sessions: collie.success.entries,
      ...collie.success.unread,
    });
    for (const one of collie.success.words) {
      if (since === null || epochMs(one.at) >= since) {
        messages.push(one);
      }
    }
  }
  const returned: Gathered = { stores, messages, skipped };
  return returned;
});

export const ownInventory = Effect.fn("OwnWords.inventory")(function* (places: OwnPlaces) {
  const { stores } = yield* gather(places, null);
  return { stores };
});

export const readOwnWords = Effect.fn("OwnWords.read")(function* (places: OwnPlaces, now: number) {
  const since = now - DAYS * 24 * 60 * 60 * 1000;
  const gathered = yield* gather(places, since);
  const cutOnes = new Set<OwnMessage>();
  const { kept, leftOut } = withinCaps(
    Arr.map(gathered.messages, (message) => {
      const clean = redact(message.text);
      const one = { ...message, text: pipe(clean, Str.slice(0, MOST_IN_ONE)) };
      if (one.text !== clean) {
        cutOnes.add(one);
      }
      return one;
    }),
  );
  const returned: OwnWords = {
    messages: kept,
    stores: gathered.stores,
    skipped: gathered.skipped,
    leftOut,
    cut: Arr.filter(kept, (one) => cutOnes.has(one)).length,
  };
  return returned;
});
