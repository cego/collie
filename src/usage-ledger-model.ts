import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Duration, Option, Order, Schema } from "effect";
import { epochMs } from "./time";
import type { Metric } from "./metrics";

// WARNING: null is a category the harness does not report, never 0.
export const Count = Schema.NullOr(Schema.Finite);
export type Count = typeof Count.Type;

// WARNING: output includes reasoning; input excludes cache reads and cache creation.
const CategoryFields = {
  input: Count,
  cacheRead: Count,
  cacheCreation: Count,
  output: Count,
  reasoning: Count,
};
type Categories = { readonly [K in keyof typeof CategoryFields]: Count };

export const Startup = Schema.Struct({
  system: Count,
  persona: Count,
  project: Count,
  tools: Count,
  skills: Count,
});
export type Startup = typeof Startup.Type;

export const Happening = Schema.Literals(["compaction", "tool", "reminder", "repair"]);
export type Happening = typeof Happening.Type;

const Keys = {
  key: Schema.String,
  at: Schema.String,
  agent: Schema.String,
  session: Schema.String,
  parent: Schema.NullOr(Schema.String),
  step: Schema.String,
};

export const UsageEntry = Schema.Union([
  Schema.Struct({
    what: Schema.Literal("request"),
    ...Keys,
    harness: Schema.String,
    model: Schema.NullOr(Schema.String),
    effort: Schema.NullOr(Schema.String),
    head: Schema.NullOr(Schema.String),
    count: Schema.optionalKey(Schema.Int),
    cacheCreation5m: Schema.optionalKey(Count),
    cacheCreation1h: Schema.optionalKey(Count),
    ...CategoryFields,
  }),
  Schema.Struct({ what: Happening, ...Keys, chars: Count }),
  Schema.Struct({
    what: Schema.Literal("session"),
    agent: Schema.String,
    session: Schema.String,
    harness: Schema.String,
    recovery: Schema.Boolean,
    startup: Startup,
  }),
]);
export type UsageEntry = typeof UsageEntry.Type;
type RequestEntry = Extract<UsageEntry, { what: "request" }>;
type HappeningEntry = Extract<UsageEntry, { what: Happening }>;
type SessionEntry = Extract<UsageEntry, { what: "session" }>;

export const Format = Schema.Literals(["claude", "codex", "pi", "opencode", "antigravity"]);
export type Format = typeof Format.Type;

export const Source = Schema.Struct({
  path: Schema.String,
  format: Format,
  parent: Schema.NullOr(Schema.String),
});
export type Source = typeof Source.Type;

export interface Request extends Categories {
  readonly key: string;
  readonly at: number;
  readonly session: string;
  readonly parent: string | null;
  readonly model: string | null;
  readonly cacheCreation5m?: Count;
  readonly cacheCreation1h?: Count;
}

export interface Event {
  readonly what: Happening;
  readonly key: string;
  readonly at: number;
  readonly session: string;
  readonly parent: string | null;
  readonly chars: Count;
}

export interface Reading {
  readonly requests: ReadonlyArray<Request>;
  readonly events: ReadonlyArray<Event>;
  readonly startup: ReadonlyArray<{ readonly session: string; readonly startup: Partial<Startup> }>;
}

export const REMINDER_OPENING = "Your turn ended without writing your Output.";
export const REPAIR_OPENING = "Your Output file is not usable:";

const retryOf = (text: string) => {
  const returned: Happening | null = Str.includes(REMINDER_OPENING)(text)
    ? "reminder"
    : Str.includes(REPAIR_OPENING)(text)
      ? "repair"
      : null;
  return returned;
};

const lines = (text: string) => Arr.filter(Str.split(text, "\n"), (line) => Str.trim(line) !== "");

const TextBlock = Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) });
const decodeText = Schema.decodeUnknownOption(
  Schema.Union([Schema.String, Schema.Array(TextBlock)]),
);

const charsOf: (content: Schema.Json) => number | null = (content) =>
  Option.match(decodeText(content), {
    onNone: () => null,
    onSome: (text) =>
      Str.isString(text)
        ? text.length
        : Arr.reduce(text, 0, (sum, block) => sum + (block.text?.length ?? 0)),
  });

const textOf = (content: Schema.Json) =>
  Option.match(decodeText(content), {
    onNone: () => "",
    onSome: (text) =>
      Str.isString(text)
        ? text
        : Arr.join(
            Arr.map(text, (block) => block.text ?? ""),
            "\n",
          ),
  });

const stemOf = (path: string) => Str.replace(/\.jsonl$/, "")(Str.split(path, "/").at(-1) ?? path);

const msOf = (iso: string | undefined) => (iso === undefined ? Number.NaN : epochMs(iso));

const CacheCreationBreakdown = Schema.Struct({
  ephemeral_5m_input_tokens: Schema.optionalKey(Count),
  ephemeral_1h_input_tokens: Schema.optionalKey(Count),
});

const ClaudeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      subtype: Schema.optionalKey(Schema.String),
      uuid: Schema.optionalKey(Schema.String),
      sessionId: Schema.optionalKey(Schema.String),
      agentId: Schema.optionalKey(Schema.String),
      requestId: Schema.optionalKey(Schema.String),
      timestamp: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(
        Schema.Struct({
          id: Schema.optionalKey(Schema.String),
          model: Schema.optionalKey(Schema.String),
          content: Schema.optionalKey(Schema.Json),
          usage: Schema.optionalKey(
            Schema.Struct({
              input_tokens: Schema.optionalKey(Count),
              cache_creation_input_tokens: Schema.optionalKey(Count),
              cache_creation: Schema.optionalKey(Schema.NullOr(CacheCreationBreakdown)),
              cache_read_input_tokens: Schema.optionalKey(Count),
              output_tokens: Schema.optionalKey(Count),
              output_tokens_details: Schema.optionalKey(
                Schema.NullOr(Schema.Struct({ thinking_tokens: Schema.optionalKey(Count) })),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
);

const ToolResults = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      type: Schema.String,
      tool_use_id: Schema.optionalKey(Schema.String),
      content: Schema.optionalKey(Schema.Json),
    }),
  ),
);

const readClaude = (text: string, source: Source) => {
  const requests: Array<Request> = [];
  const events: Array<Event> = [];
  for (const line of lines(text)) {
    const decoded = ClaudeLine(line);
    if (Option.isNone(decoded)) {
      continue;
    }
    const one = decoded.value;
    const session =
      source.parent === null
        ? (one.sessionId ?? stemOf(source.path))
        : (one.agentId ?? stemOf(source.path));
    const at = msOf(one.timestamp);
    const parent = source.parent === null ? null : (one.sessionId ?? source.parent);
    const usage = one.message?.usage;
    if (one.type === "assistant" && usage !== undefined && one.message?.model !== "<synthetic>") {
      requests.push({
        key: one.message?.id ?? one.requestId ?? one.uuid ?? line,
        at,
        session,
        parent,
        model: one.message?.model ?? null,
        input: usage.input_tokens ?? null,
        cacheRead: usage.cache_read_input_tokens ?? null,
        cacheCreation: usage.cache_creation_input_tokens ?? null,
        cacheCreation5m: usage.cache_creation?.ephemeral_5m_input_tokens ?? null,
        cacheCreation1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? null,
        output: usage.output_tokens ?? null,
        reasoning: usage.output_tokens_details?.thinking_tokens ?? null,
      });
      continue;
    }
    const base = { at, session, parent };
    if (one.type === "system" && one.subtype === "compact_boundary") {
      events.push({ ...base, what: "compaction", key: one.uuid ?? line, chars: null });
      continue;
    }
    if (one.type !== "user") {
      continue;
    }
    const content = one.message?.content;
    const results = Option.getOrElse(ToolResults(content), () => []);
    for (const result of results) {
      if (result.type !== "tool_result") {
        continue;
      }
      events.push({
        ...base,
        what: "tool",
        key: result.tool_use_id ?? line,
        chars: charsOf(result.content ?? ""),
      });
    }
    const retry = retryOf(textOf(content ?? ""));
    if (retry !== null) {
      events.push({ ...base, what: retry, key: one.uuid ?? line, chars: null });
    }
  }
  const returned: Reading = { requests, events, startup: [] };
  return returned;
};

const CodexLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      timestamp: Schema.optionalKey(Schema.String),
      type: Schema.String,
      payload: Schema.optionalKey(
        Schema.Struct({
          type: Schema.optionalKey(Schema.String),
          id: Schema.optionalKey(Schema.String),
          role: Schema.optionalKey(Schema.String),
          thread_id: Schema.optionalKey(Schema.String),
          session_id: Schema.optionalKey(Schema.String),
          response_id: Schema.optionalKey(Schema.String),
          call_id: Schema.optionalKey(Schema.String),
          model: Schema.optionalKey(Schema.String),
          base_instructions: Schema.optionalKey(
            Schema.NullOr(Schema.Union([Schema.String, Schema.Struct({ text: Schema.String })])),
          ),
          content: Schema.optionalKey(Schema.Json),
          output: Schema.optionalKey(Schema.Json),
          usage: Schema.optionalKey(
            Schema.Struct({
              input_tokens: Schema.Finite,
              cached_input_tokens: Schema.optionalKey(Schema.Finite),
              cache_write_input_tokens: Schema.optionalKey(Schema.Finite),
              output_tokens: Schema.Finite,
              reasoning_output_tokens: Schema.optionalKey(Schema.Finite),
            }),
          ),
        }),
      ),
    }),
  ),
);

const PROJECT_INSTRUCTIONS = "# AGENTS.md instructions";

const InputText = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })),
);

// WARNING: Codex's input_tokens include the cached ones, and its output includes reasoning.
const readCodex = (text: string, source: Source) => {
  const requests: Array<Request> = [];
  const events: Array<Event> = [];
  const startup = new Map<string, Partial<Startup>>();
  let session = stemOf(source.path);
  const started = (patch: Partial<Startup>) =>
    startup.set(session, { ...startup.get(session), ...patch });
  for (const line of lines(text)) {
    const decoded = CodexLine(line);
    if (Option.isNone(decoded)) {
      continue;
    }
    const one = decoded.value;
    const payload = one.payload;
    const at = msOf(one.timestamp);
    if (one.type === "session_meta") {
      session = payload?.id ?? session;
      const base = payload?.base_instructions;
      if (base !== undefined && base !== null) {
        started({ system: Str.isString(base) ? base.length : base.text.length });
      }
      continue;
    }
    const base = { at, session, parent: source.parent };
    if (one.type === "compacted") {
      events.push({
        ...base,
        what: "compaction",
        key: `compacted:${one.timestamp ?? line}`,
        chars: null,
      });
      continue;
    }
    if (one.type === "token_usage_record" && payload?.usage !== undefined) {
      const usage = payload.usage;
      const cached = usage.cached_input_tokens ?? 0;
      const written = usage.cache_write_input_tokens ?? null;
      requests.push({
        key: payload.response_id ?? line,
        at,
        session: payload.thread_id ?? payload.session_id ?? session,
        parent: source.parent,
        model: payload.model ?? null,
        input: usage.input_tokens - cached - (written ?? 0),
        cacheRead: usage.cached_input_tokens ?? null,
        cacheCreation: written,
        cacheCreation5m: null,
        cacheCreation1h: null,
        output: usage.output_tokens,
        reasoning: usage.reasoning_output_tokens ?? null,
      });
      continue;
    }
    if (one.type !== "response_item" || payload === undefined) {
      continue;
    }
    if (payload.type === "additional_tools") {
      started({ tools: line.length });
    } else if (
      payload.type === "function_call_output" ||
      payload.type === "custom_tool_call_output"
    ) {
      events.push({
        ...base,
        what: "tool",
        key: payload.call_id ?? line,
        chars: Str.isString(payload.output) ? payload.output.length : line.length,
      });
    } else if (payload.type === "message" && payload.role === "user") {
      const said = Arr.join(
        Arr.map(
          Option.getOrElse(InputText(payload.content), () => []),
          (part) => part.text ?? "",
        ),
        "\n",
      );
      if (Str.startsWith(PROJECT_INSTRUCTIONS)(said)) {
        started({ project: said.length });
      }
      const retry = retryOf(said);
      if (retry !== null) {
        events.push({
          ...base,
          what: retry,
          key: payload.id ?? `${one.timestamp}:${retry}`,
          chars: null,
        });
      }
    }
  }
  const returned: Reading = {
    requests,
    events,
    startup: Arr.map([...startup], ([one, found]) => ({ session: one, startup: found })),
  };
  return returned;
};

const PiLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      id: Schema.optionalKey(Schema.String),
      timestamp: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(
        Schema.Struct({
          role: Schema.String,
          model: Schema.optionalKey(Schema.String),
          responseId: Schema.optionalKey(Schema.String),
          toolCallId: Schema.optionalKey(Schema.String),
          content: Schema.optionalKey(Schema.Json),
          usage: Schema.optionalKey(
            Schema.Struct({
              input: Schema.Finite,
              output: Schema.Finite,
              cacheRead: Schema.optionalKey(Schema.Finite),
              cacheWrite: Schema.optionalKey(Schema.Finite),
              cache_creation: Schema.optionalKey(Schema.NullOr(CacheCreationBreakdown)),
              reasoning: Schema.optionalKey(Schema.Finite),
            }),
          ),
        }),
      ),
    }),
  ),
);

// WARNING: a resumed or forked Pi session copies entries, which keep their response id.
const readPi = (text: string, source: Source) => {
  const requests: Array<Request> = [];
  const events: Array<Event> = [];
  const session = stemOf(source.path);
  for (const line of lines(text)) {
    const decoded = PiLine(line);
    if (Option.isNone(decoded)) {
      continue;
    }
    const one = decoded.value;
    const base = { at: msOf(one.timestamp), session, parent: source.parent };
    if (one.type === "compaction") {
      events.push({ ...base, what: "compaction", key: one.id ?? line, chars: null });
      continue;
    }
    const message = one.message;
    if (one.type !== "message" || message === undefined) {
      continue;
    }
    if (message.role === "assistant" && message.usage !== undefined) {
      const usage = message.usage;
      requests.push({
        ...base,
        key: message.responseId ?? one.id ?? line,
        model: message.model ?? null,
        input: usage.input,
        cacheRead: usage.cacheRead ?? null,
        cacheCreation: usage.cacheWrite ?? null,
        cacheCreation5m: usage.cache_creation?.ephemeral_5m_input_tokens ?? null,
        cacheCreation1h: usage.cache_creation?.ephemeral_1h_input_tokens ?? null,
        output: usage.output,
        reasoning: usage.reasoning ?? null,
      });
    } else if (message.role === "toolResult") {
      events.push({
        ...base,
        what: "tool",
        key: message.toolCallId ?? one.id ?? line,
        chars: charsOf(message.content ?? ""),
      });
    } else if (message.role === "user") {
      const retry = retryOf(textOf(message.content ?? ""));
      if (retry !== null) {
        events.push({ ...base, what: retry, key: one.id ?? line, chars: null });
      }
    }
  }
  const returned: Reading = { requests, events, startup: [] };
  return returned;
};

const OpenCodeLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      parent: Schema.optionalKey(Schema.NullOr(Schema.String)),
      role: Schema.optionalKey(Schema.String),
      chars: Schema.optionalKey(Schema.Finite),
      info: Schema.optionalKey(
        Schema.Struct({
          id: Schema.String,
          sessionID: Schema.String,
          role: Schema.String,
          modelID: Schema.optionalKey(Schema.NullOr(Schema.String)),
          mode: Schema.optionalKey(Schema.NullOr(Schema.String)),
          summary: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
          time: Schema.optionalKey(Schema.Struct({ created: Schema.optionalKey(Schema.Finite) })),
          tokens: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({
                input: Schema.Finite,
                output: Schema.Finite,
                reasoning: Schema.optionalKey(Schema.Finite),
                cache: Schema.optionalKey(
                  Schema.Struct({
                    read: Schema.Finite,
                    write: Schema.Finite,
                    ephemeral_5m_input_tokens: Schema.optionalKey(Count),
                    ephemeral_1h_input_tokens: Schema.optionalKey(Count),
                  }),
                ),
              }),
            ),
          ),
        }),
      ),
      part: Schema.optionalKey(
        Schema.Struct({
          id: Schema.String,
          sessionID: Schema.String,
          type: Schema.String,
          callID: Schema.optionalKey(Schema.String),
          text: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
);

// WARNING: OpenCode's output leaves reasoning out, so output here is the two added.
const readOpenCode = (text: string) => {
  const requests: Array<Request> = [];
  const events: Array<Event> = [];
  for (const line of lines(text)) {
    const decoded = OpenCodeLine(line);
    if (Option.isNone(decoded)) {
      continue;
    }
    const one = decoded.value;
    const parent = one.parent ?? null;
    const info = one.info;
    if (one.type === "message" && info !== undefined && info.role === "assistant") {
      const base = { at: info.time?.created ?? Number.NaN, session: info.sessionID, parent };
      if (info.summary === true || info.mode === "compaction") {
        events.push({ ...base, what: "compaction", key: info.id, chars: null });
      }
      const tokens = info.tokens;
      if (tokens === undefined || tokens === null) {
        continue;
      }
      const reasoning = tokens.reasoning ?? null;
      requests.push({
        ...base,
        key: info.id,
        model: info.modelID ?? null,
        input: tokens.input,
        cacheRead: tokens.cache?.read ?? null,
        cacheCreation: tokens.cache?.write ?? null,
        cacheCreation5m: tokens.cache?.ephemeral_5m_input_tokens ?? null,
        cacheCreation1h: tokens.cache?.ephemeral_1h_input_tokens ?? null,
        output: tokens.output + (reasoning ?? 0),
        reasoning,
      });
      continue;
    }
    const part = one.part;
    if (one.type !== "part" || part === undefined) {
      continue;
    }
    const base = { at: Number.NaN, session: part.sessionID, parent };
    if (part.type === "tool") {
      events.push({ ...base, what: "tool", key: part.callID ?? part.id, chars: one.chars ?? null });
    } else if (part.type === "text" && one.role === "user") {
      const retry = retryOf(part.text ?? "");
      if (retry !== null) {
        events.push({ ...base, what: retry, key: part.id, chars: null });
      }
    }
  }
  const returned: Reading = { requests, events, startup: [] };
  return returned;
};

const AgyLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      step_index: Schema.optionalKey(Schema.Finite),
      source: Schema.optionalKey(Schema.String),
      type: Schema.optionalKey(Schema.String),
      created_at: Schema.optionalKey(Schema.String),
      model: Schema.optionalKey(Schema.String),
      input_tokens: Schema.optionalKey(Count),
      cache_read_tokens: Schema.optionalKey(Count),
      output_tokens: Schema.optionalKey(Count),
      content: Schema.optionalKey(Schema.String),
    }),
  ),
);

const agySessionOf = (path: string) => {
  const matched = /\/([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/.exec(path);
  return matched?.[1] ?? stemOf(path);
};

const readAntigravity = (text: string, source: Source) => {
  const requests: Array<Request> = [];
  const events: Array<Event> = [];
  const session = agySessionOf(source.path);
  for (const [index, line] of lines(text).entries()) {
    const decoded = AgyLine(line);
    if (Option.isNone(decoded)) {
      continue;
    }
    const one = decoded.value;
    const step = one.step_index ?? index;
    const key = `${session}:${step}`;
    const base = { at: msOf(one.created_at), session, parent: source.parent };
    if (one.type === "PLANNER_RESPONSE" && one.input_tokens !== undefined) {
      requests.push({
        ...base,
        key,
        model: one.model ?? null,
        input: one.input_tokens,
        cacheRead: one.cache_read_tokens ?? null,
        cacheCreation: null,
        cacheCreation5m: null,
        cacheCreation1h: null,
        output: one.output_tokens ?? null,
        reasoning: null,
      });
    } else if (one.type === "CHECKPOINT") {
      events.push({ ...base, what: "compaction", key, chars: null });
    } else if (one.type === "GENERIC") {
      events.push({ ...base, what: "tool", key, chars: one.content?.length ?? null });
    } else if (one.type === "USER_INPUT" && one.content !== undefined) {
      const retry = retryOf(one.content);
      if (retry !== null) {
        events.push({ ...base, what: retry, key, chars: null });
      }
    }
  }
  const returned: Reading = { requests, events, startup: [] };
  return returned;
};

export const readSource = (source: Source, text: string) => {
  switch (source.format) {
    case "claude":
      return readClaude(text, source);
    case "codex":
      return readCodex(text, source);
    case "pi":
      return readPi(text, source);
    case "opencode":
      return readOpenCode(text);
    case "antigravity":
      return readAntigravity(text, source);
  }
};

// WARNING: unavailable where either part is, since a total of what was reported would read as the whole.
const plus: (a: Count, b: Count) => Count = (a, b) => (a === null || b === null ? null : a + b);
const larger: (a: Count, b: Count) => Count = (a, b) =>
  a === null ? b : b === null ? a : Math.max(a, b);

export const contextOf: (one: Categories) => Count = (one) =>
  Arr.reduce([one.cacheRead, one.cacheCreation], one.input, (sum: Count, part) =>
    sum === null ? part : sum + (part ?? 0),
  );

const mergeRequest: (kept: RequestEntry, more: RequestEntry) => RequestEntry = (kept, more) => {
  const cacheCreation5m = larger(kept.cacheCreation5m ?? null, more.cacheCreation5m ?? null);
  const cacheCreation1h = larger(kept.cacheCreation1h ?? null, more.cacheCreation1h ?? null);
  return {
    ...kept,
    input: larger(kept.input, more.input),
    cacheRead: larger(kept.cacheRead, more.cacheRead),
    cacheCreation: larger(kept.cacheCreation, more.cacheCreation),
    ...(cacheCreation5m !== null && { cacheCreation5m }),
    ...(cacheCreation1h !== null && { cacheCreation1h }),
    output: larger(kept.output, more.output),
    reasoning: larger(kept.reasoning, more.reasoning),
    model: kept.model ?? more.model,
  };
};

export type CacheTelemetrySample = Pick<
  Request,
  "at" | "cacheRead" | "cacheCreation" | "cacheCreation5m" | "cacheCreation1h"
>;

const FIVE_MINUTES_MS = 5 * 60 * 1000;

export function observedCacheTtlOf(requests: ReadonlyArray<CacheTelemetrySample>) {
  for (let i = requests.length - 1; i >= 0; i -= 1) {
    const one = requests[i]!;
    const h1 = one.cacheCreation1h ?? 0;
    const m5 = one.cacheCreation5m ?? 0;
    if (h1 > 0 && h1 >= m5) {
      const returned: Duration.Duration | null = Duration.hours(1);
      return returned;
    }
    if (m5 > 0) {
      const returned: Duration.Duration | null = Duration.minutes(5);
      return returned;
    }
  }
  const timed = Arr.sort(
    Arr.filter(requests, (one) => Number.isFinite(one.at)),
    Order.mapInput(Order.Number, (one: CacheTelemetrySample) => one.at),
  );
  for (let i = timed.length - 1; i >= 1; i -= 1) {
    const prev = timed[i - 1]!;
    const curr = timed[i]!;
    const gap = curr.at - prev.at;
    const read = curr.cacheRead ?? 0;
    const written = curr.cacheCreation ?? 0;
    if (gap > FIVE_MINUTES_MS && read > 0 && read > written) {
      const returned: Duration.Duration | null = Duration.hours(1);
      return returned;
    }
  }
  const returned: Duration.Duration | null = null;
  return returned;
}

export interface Ledger {
  readonly requests: ReadonlyMap<string, RequestEntry>;
  readonly happenings: ReadonlyMap<string, HappeningEntry>;
  readonly sessions: ReadonlyMap<string, SessionEntry>;
}

export const happeningKey = (one: { readonly what: string; readonly key: string }) =>
  `${one.what}:${one.key}`;
export const sessionKey = (one: { readonly agent: string; readonly session: string }) =>
  `${one.agent}\u0000${one.session}`;

export const entryKeyOf = (entry: UsageEntry) =>
  entry.what === "request"
    ? `request:${entry.key}`
    : entry.what === "session"
      ? `session:${sessionKey(entry)}`
      : happeningKey(entry);

export const mergeUsageEntry = (kept: UsageEntry, more: UsageEntry) => {
  if (kept.what === "request" && more.what === "request") {
    const merged: UsageEntry = mergeRequest(kept, more);
    return merged;
  }
  if (kept.what === "session" && more.what === "session") {
    const merged: UsageEntry = { ...kept, recovery: kept.recovery || more.recovery };
    return merged;
  }
  if (kept.what !== "request" && kept.what !== "session" && more.what === kept.what) {
    const merged: UsageEntry = { ...kept, chars: larger(kept.chars, more.chars) };
    return merged;
  }
  return kept;
};

export const usageEntryChanged = (kept: UsageEntry, merged: UsageEntry) => {
  if (kept.what === "request" && merged.what === "request") {
    return (
      merged.input !== kept.input ||
      merged.cacheRead !== kept.cacheRead ||
      merged.cacheCreation !== kept.cacheCreation ||
      (merged.cacheCreation5m ?? null) !== (kept.cacheCreation5m ?? null) ||
      (merged.cacheCreation1h ?? null) !== (kept.cacheCreation1h ?? null) ||
      merged.output !== kept.output ||
      merged.reasoning !== kept.reasoning ||
      merged.model !== kept.model
    );
  }
  if (kept.what === "session" && merged.what === "session") {
    return merged.recovery !== kept.recovery;
  }
  if (kept.what !== "request" && kept.what !== "session" && merged.what === kept.what) {
    return merged.chars !== kept.chars;
  }
  return false;
};

export interface UsageTotalRow {
  readonly run: string;
  readonly model: string;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  readonly cache_write_tokens: number;
  readonly reasoning_tokens: number;
  readonly requests: number;
  readonly cost_usd: number;
  readonly updated_at: string;
}

export const ledgerOf = (entries: ReadonlyArray<UsageEntry>) => {
  const requests = new Map<string, RequestEntry>();
  const happenings = new Map<string, HappeningEntry>();
  const sessions = new Map<string, SessionEntry>();
  for (const entry of entries) {
    if (entry.what === "request") {
      const kept = requests.get(entry.key);
      requests.set(entry.key, kept === undefined ? entry : mergeRequest(kept, entry));
    } else if (entry.what === "session") {
      const kept = sessions.get(sessionKey(entry));
      sessions.set(
        sessionKey(entry),
        kept === undefined ? entry : { ...kept, recovery: kept.recovery || entry.recovery },
      );
    } else {
      const kept = happenings.get(happeningKey(entry));
      happenings.set(
        happeningKey(entry),
        kept === undefined ? entry : { ...kept, chars: larger(kept.chars, entry.chars) },
      );
    }
  }
  const returned: Ledger = { requests, happenings, sessions };
  return returned;
};

export const adds = (ledger: Ledger, entry: UsageEntry) => {
  if (entry.what === "session") {
    const kept = ledger.sessions.get(sessionKey(entry));
    return kept === undefined || (entry.recovery && !kept.recovery);
  }
  if (entry.what === "request") {
    const kept = ledger.requests.get(entry.key);
    if (kept === undefined) {
      return true;
    }
    const merged = mergeRequest(kept, entry);
    return (
      Arr.some(
        ["input", "cacheRead", "cacheCreation", "output", "reasoning"] as const,
        (field) => merged[field] !== kept[field],
      ) ||
      (merged.cacheCreation5m ?? null) !== (kept.cacheCreation5m ?? null) ||
      (merged.cacheCreation1h ?? null) !== (kept.cacheCreation1h ?? null)
    );
  }
  const kept = ledger.happenings.get(happeningKey(entry));
  return kept === undefined || larger(kept.chars, entry.chars) !== kept.chars;
};

export const recoveryOf = (ledger: Ledger) => {
  const retries = Arr.filter(
    [...ledger.happenings.values()],
    (one) => one.parent === null && (one.what === "repair" || one.what === "reminder"),
  );
  const returned: (one: RequestEntry) => boolean = (one) => {
    const owner = sessionKey({ agent: one.agent, session: one.parent ?? one.session });
    return (
      ledger.sessions.get(owner)?.recovery === true ||
      Arr.some(
        retries,
        (retry) =>
          sessionKey(retry) === owner &&
          retry.step === one.step &&
          epochMs(retry.at) <= epochMs(one.at),
      )
    );
  };
  return returned;
};

export interface Tally extends Categories {
  readonly requests: number;
}

const NO_COUNT: Count = null;

const NOTHING: Tally = {
  requests: 0,
  input: null,
  cacheRead: null,
  cacheCreation: null,
  output: null,
  reasoning: null,
};

const ZERO: Tally = {
  requests: 0,
  input: 0,
  cacheRead: 0,
  cacheCreation: 0,
  output: 0,
  reasoning: 0,
};

const noneOf: (totals: Tally) => Tally = (totals) => ({
  requests: 0,
  input: totals.input === null ? null : 0,
  cacheRead: totals.cacheRead === null ? null : 0,
  cacheCreation: totals.cacheCreation === null ? null : 0,
  output: totals.output === null ? null : 0,
  reasoning: totals.reasoning === null ? null : 0,
});

const tally: (rows: ReadonlyArray<Categories & { readonly count?: number }>) => Tally = (rows) =>
  rows.length === 0
    ? NOTHING
    : Arr.reduce(rows, ZERO, (sum, one) => ({
        requests: sum.requests + (one.count ?? 1),
        input: plus(sum.input, one.input),
        cacheRead: plus(sum.cacheRead, one.cacheRead),
        cacheCreation: plus(sum.cacheCreation, one.cacheCreation),
        output: plus(sum.output, one.output),
        reasoning: plus(sum.reasoning, one.reasoning),
      }));

const sum: (a: Tally, b: Tally) => Tally = (a, b) =>
  a.requests === 0
    ? b
    : b.requests === 0
      ? a
      : {
          requests: a.requests + b.requests,
          input: plus(a.input, b.input),
          cacheRead: plus(a.cacheRead, b.cacheRead),
          cacheCreation: plus(a.cacheCreation, b.cacheCreation),
          output: plus(a.output, b.output),
          reasoning: plus(a.reasoning, b.reasoning),
        };

interface Parented {
  readonly runId: string;
  readonly parent: string | null;
}

export const descendantsOf: (runs: ReadonlyArray<Parented>, runId: string) => Array<string> = (
  runs,
  runId,
) =>
  Arr.flatMap(
    Arr.filter(runs, (one: Parented) => one.parent === runId),
    (one: Parented) => [one.runId, ...descendantsOf(runs, one.runId)],
  );

// WARNING: a child whose usage could not be read leaves every category of the total unavailable.
export const withChildren: (
  own: Usage,
  children: ReadonlyArray<{ readonly runId: string; readonly usage: Usage | null }>,
) => Usage = (own, children) => ({
  ...own,
  children: Arr.map(children, ({ runId, usage }) =>
    usage === null ? { runId, ...NOTHING, unreadable: true } : { runId, ...usage.totals },
  ),
  withChildren: Arr.some(children, ({ usage }) => usage === null)
    ? NOTHING
    : Arr.reduce(children, own.totals, (total, { usage }) =>
        usage === null ? total : sum(total, usage.totals),
      ),
});

const grouped = (rows: ReadonlyArray<RequestEntry>, by: (one: RequestEntry) => string) => {
  const groups = new Map<string, Array<RequestEntry>>();
  for (const one of rows) {
    groups.set(by(one), [...(groups.get(by(one)) ?? []), one]);
  }
  return Arr.map([...groups], ([value, members]) => [value, tally(members)] as const);
};

export interface SessionUsage extends Tally {
  readonly agent: string;
  readonly session: string;
  readonly harness: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly recovery: boolean;
  readonly initialContext: Count;
  readonly peakContext: Count;
  readonly compactions: number;
  readonly toolResultChars: number;
  readonly reminders: number;
  readonly repairs: number;
  readonly startup: Startup | null;
  readonly subagents: ReadonlyArray<{ readonly session: string } & Tally>;
}

export interface Usage {
  readonly totals: Tally;
  readonly recovery: Tally;
  readonly steps: ReadonlyArray<{ readonly step: string } & Tally>;
  readonly heads: ReadonlyArray<{ readonly head: string } & Tally>;
  readonly sessions: ReadonlyArray<SessionUsage>;
  readonly rounds: ReadonlyArray<{
    readonly round: string;
    readonly at: string;
    readonly context: Count;
  }>;
  readonly children?: ReadonlyArray<{ readonly runId: string; readonly unreadable?: true } & Tally>;
  readonly withChildren?: Tally;
}

const byTime = <A extends { readonly at: string }>(rows: ReadonlyArray<A>) =>
  Arr.sortWith(rows, (one) => epochMs(one.at), Order.Number);

export const usageOf = (entries: ReadonlyArray<UsageEntry>, lines: ReadonlyArray<Metric> = []) => {
  const ledger = ledgerOf(entries);
  const requests = byTime([...ledger.requests.values()]);
  const happenings = [...ledger.happenings.values()];
  const own = Arr.filter(requests, (one) => one.parent === null);
  const keys = new Map<string, { readonly agent: string; readonly session: string }>();
  for (const one of own) {
    keys.set(sessionKey(one), { agent: one.agent, session: one.session });
  }
  for (const one of ledger.sessions.values()) {
    keys.set(sessionKey(one), one);
  }
  const sessions = Arr.map([...keys.values()], (at) => {
    const mine = Arr.filter(own, (one) => sessionKey(one) === sessionKey(at));
    const happened = Arr.filter(
      happenings,
      (one) => one.parent === null && sessionKey(one) === sessionKey(at),
    );
    const count = (what: Happening) => Arr.filter(happened, (one) => one.what === what).length;
    const first = mine[0];
    const recorded = ledger.sessions.get(sessionKey(at));
    const openedByRepair =
      first !== undefined &&
      Arr.some(happened, (one) => one.what === "repair" && epochMs(one.at) <= epochMs(first.at));
    const subs = Arr.filter(requests, (one) => one.parent === at.session && one.agent === at.agent);
    const returned: SessionUsage = {
      agent: at.agent,
      session: at.session,
      harness: first?.harness ?? recorded?.harness ?? null,
      model: first?.model ?? null,
      effort: first?.effort ?? null,
      recovery: (recorded?.recovery ?? false) || openedByRepair,
      ...tally(mine),
      initialContext: first === undefined ? null : contextOf(first),
      peakContext: Arr.reduce(mine, NO_COUNT, (peak: Count, one) => larger(peak, contextOf(one))),
      compactions: count("compaction"),
      toolResultChars: Arr.reduce(
        Arr.filter(happened, (one) => one.what === "tool"),
        0,
        (sum, one) => sum + (one.chars ?? 0),
      ),
      reminders: count("reminder"),
      repairs: count("repair"),
      startup: recorded?.startup ?? null,
      subagents: Arr.map(
        grouped(subs, (one) => one.session),
        ([session, spent]) => ({
          session,
          ...spent,
        }),
      ),
    };
    return returned;
  });
  const recovering = new Set(
    Arr.map(
      Arr.filter(sessions, (one) => one.recovery),
      sessionKey,
    ),
  );
  const retried = recoveryOf(ledger);
  const rounds = Arr.map(
    Arr.filter(lines, (line) => line.kind === "round"),
    (line) => {
      const before = Arr.filter(own, (one) => epochMs(one.at) <= epochMs(line.at)).at(-1);
      return {
        round: line.subject,
        at: line.at,
        context: before === undefined ? null : contextOf(before),
      };
    },
  );
  const recoveries = Arr.filter(
    requests,
    (one) =>
      recovering.has(sessionKey({ agent: one.agent, session: one.parent ?? one.session })) ||
      retried(one),
  );
  const totals = tally(requests);
  const returned: Usage = {
    totals,
    recovery: recoveries.length === 0 ? noneOf(totals) : tally(recoveries),
    steps: Arr.map(
      grouped(requests, (one) => one.step),
      ([step, spent]) => ({ step, ...spent }),
    ),
    heads: Arr.map(
      grouped(
        Arr.filter(requests, (one) => one.head !== null),
        (one) => one.head ?? "",
      ),
      ([head, spent]) => ({ head, ...spent }),
    ),
    sessions,
    rounds,
  };
  return returned;
};

const said = (value: Count) => (value === null ? "unavailable" : String(value));

const tallyLine = (one: Tally) =>
  `${one.requests} requests: output ${said(one.output)} (reasoning ${said(one.reasoning)} of it), cache read ${said(one.cacheRead)}, cache creation ${said(one.cacheCreation)}, uncached input ${said(one.input)}`;

const startupLine = (startup: Startup) =>
  `start-up, in characters: system ${said(startup.system)}, persona ${said(startup.persona)}, project ${said(startup.project)}, tools ${said(startup.tools)}, skills ${said(startup.skills)}`;

export const usageLines = (usage: Usage) => {
  if (
    usage.totals.requests === 0 &&
    usage.sessions.length === 0 &&
    (usage.children ?? []).length === 0
  ) {
    const nothing: ReadonlyArray<string> = [
      `rounds: ${usage.rounds.length}`,
      "tokens: nothing recorded",
    ];
    return nothing;
  }
  const returned: ReadonlyArray<string> = [
    `rounds: ${usage.rounds.length}`,
    `tokens: ${tallyLine(usage.totals)}`,
    `  recovery: ${tallyLine(usage.recovery)}`,
    ...Arr.map(usage.steps, (one) => `  step ${one.step}: ${tallyLine(one)}`),
    ...Arr.flatMap(usage.sessions, (one) => [
      `  agent ${one.agent} session ${one.session}${one.recovery ? " (recovery)" : ""}: ${tallyLine(one)}`,
      `    context: first ${said(one.initialContext)}, peak ${said(one.peakContext)}; ${one.compactions} compactions, ${one.toolResultChars} characters of tool results, ${one.reminders} reminders, ${one.repairs} repairs`,
      ...(one.startup === null ? [] : [`    ${startupLine(one.startup)}`]),
      ...Arr.map(one.subagents, (sub) => `    sub-agent ${sub.session}: ${tallyLine(sub)}`),
    ]),
    ...Arr.map(usage.children ?? [], (child) =>
      child.unreadable === true
        ? `  child Run ${child.runId}: its records could not be read`
        : `  child Run ${child.runId}: ${tallyLine(child)}`,
    ),
    ...(usage.withChildren === undefined || (usage.children ?? []).length === 0
      ? []
      : Arr.some(usage.children ?? [], (child) => child.unreadable === true)
        ? ["tokens with child Runs: unavailable"]
        : [`tokens with child Runs: ${tallyLine(usage.withChildren)}`]),
  ];
  return returned;
};
