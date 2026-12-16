// WARNING: Each OpenCode v2 agent runs its own `opencode serve` with its own OPENCODE_CONFIG_CONTENT and password; Collie creates or resumes the session on it and attaches the TUI with --server and --session.
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Arr from "effect/Array";
import { Data, Effect, Schema } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
const reason = (error: { readonly message: string }) => error.message;

export class OpenCodeError extends Data.TaggedError("OpenCodeError")<{
  readonly message: string;
}> {}

const failed = (message: string) => new OpenCodeError({ message });

const READ_MS = 15_000;
const COMPACT_MS = 5 * 60 * 1000;

const Session = Schema.Struct({
  id: Schema.String,
  location: Schema.optionalKey(Schema.Struct({ directory: Schema.String })),
});
const SessionEnvelope = Schema.Struct({ data: Session });

const ModelRef = Schema.Struct({
  id: Schema.String,
  providerID: Schema.String,
  variant: Schema.optionalKey(Schema.String),
});

const Message = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  finish: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(ModelRef)),
  error: Schema.optionalKey(Schema.Unknown),
  tokens: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        total: Schema.optionalKey(Schema.Finite),
        input: Schema.Finite,
        output: Schema.Finite,
        reasoning: Schema.Finite,
        cache: Schema.Struct({ read: Schema.Finite, write: Schema.Finite }),
      }),
    ),
  ),
});
const MessagesEnvelope = Schema.Struct({
  data: Schema.Array(Message),
});
export interface OpenCodeMessage extends Schema.Schema.Type<typeof Message> {}

export const COMPACTION_TYPE = "compaction";

const decode = <S extends Schema.Top>(
  what: string,
  schema: S,
  value: Schema.Schema.Type<typeof Schema.Json>,
) =>
  Schema.decodeEffect(schema)(value).pipe(
    Effect.mapError((cause) => failed(`${what}: ${String(cause)}`)),
  );

const withAuth = (request: HttpClientRequest.HttpClientRequest, password?: string | null) =>
  password
    ? HttpClientRequest.setHeader(request, "authorization", `Basic ${btoa(`opencode:${password}`)}`)
    : request;

// WARNING: non-2xx fails with the body: a compact that answered 503 is a request that did not happen.
const send = Effect.fn("OpenCode.send")(function* (
  what: string,
  request: HttpClientRequest.HttpClientRequest,
  password?: string | null,
  timeoutMs = READ_MS,
) {
  const response = yield* HttpClient.execute(withAuth(request, password)).pipe(
    Effect.timeout(timeoutMs),
    Effect.mapError((cause) =>
      cause._tag === "TimeoutError"
        ? failed(`${what} was not answered within ${timeoutMs}ms`)
        : failed(`${what}: ${reason(cause)}`),
    ),
  );
  if (response.status < 200 || response.status >= 300) {
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    return yield* failed(`${what} answered ${response.status}: ${pipe_(body, Str.slice(0, 200))}`);
  }
  if (response.status === 204) {
    return null;
  }
  return yield* response.json.pipe(Effect.mapError((cause) => failed(`${what}: ${reason(cause)}`)));
}, Effect.provide(FetchHttpClient.layer));

export interface OpenCodePermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

export const ALLOW_ALL_PERMISSIONS: ReadonlyArray<OpenCodePermissionRule> = [
  { action: "*", resource: "*", effect: "allow" },
];

export const createSession = Effect.fn("OpenCode.createSession")(function* (
  base: string,
  password?: string | null,
  permissions?: ReadonlyArray<OpenCodePermissionRule>,
) {
  const created = yield* decode(
    "POST /api/session",
    SessionEnvelope,
    yield* send(
      "POST /api/session",
      HttpClientRequest.post(`${base}/api/session`).pipe(
        HttpClientRequest.bodyJsonUnsafe(
          permissions === undefined ? {} : { permissions: [...permissions] },
        ),
      ),
      password,
    ),
  );
  return created.data.id;
});

export const sessionIsHere = Effect.fn("OpenCode.sessionIsHere")(function* (
  base: string,
  session: string,
  cwd: string,
  password?: string | null,
) {
  const what = `GET /api/session/${session}`;
  const found = yield* decode(
    what,
    SessionEnvelope,
    yield* send(what, HttpClientRequest.get(`${base}/api/session/${session}`), password),
  );
  const directory = found.data.location?.directory;
  if (directory !== undefined && directory !== cwd) {
    return yield* failed(`session ${session} is working in ${directory}, not ${cwd}`);
  }
});

// WARNING: newest-first page reversed to chronological order, so one request always sees the latest turns and compactions.
export const messages = Effect.fn("OpenCode.messages")(function* (
  base: string,
  session: string,
  password?: string | null,
) {
  const what = `GET /api/session/${session}/message`;
  const page = yield* decode(
    what,
    MessagesEnvelope,
    yield* send(
      what,
      HttpClientRequest.get(`${base}/api/session/${session}/message?order=desc&limit=100`),
      password,
    ),
  );
  return [...page.data].reverse();
});

// WARNING: reasoning tokens are left out on purpose, as OpenCode's own overflow predicate leaves them out.
export function contextTokens(message: OpenCodeMessage) {
  const tokens = message.tokens;
  if (!tokens) {
    return null;
  }
  return tokens.total ?? tokens.input + tokens.output + tokens.cache.read + tokens.cache.write;
}

// WARNING: null after a compaction, and unfinished messages are skipped: the newest then measures nothing of the rebuilt context.
export function currentContext(all: ReadonlyArray<OpenCodeMessage>) {
  for (const message of [...all].reverse()) {
    if (message.type === COMPACTION_TYPE) {
      return null;
    }
    if (message.type !== "assistant") {
      continue;
    }
    if (!message.finish) {
      continue;
    }
    return contextTokens(message);
  }
  return null;
}

export function sessionModel(all: ReadonlyArray<OpenCodeMessage>) {
  for (const message of [...all].reverse()) {
    const model = message.model;
    if (model && model.providerID && model.id) {
      return { providerID: model.providerID, modelID: model.id };
    }
  }
  return null;
}

// WARNING: prompts go through the server: keys typed before the agent's TUI serves are lost.
export const promptAsync = Effect.fn("OpenCode.promptAsync")(function* (
  base: string,
  session: string,
  text: string,
  password?: string | null,
) {
  const what = `POST /api/session/${session}/prompt`;
  yield* send(
    what,
    HttpClientRequest.post(`${base}/api/session/${session}/prompt`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ text }),
    ),
    password,
  );
});

// WARNING: a 200 only enqueues compaction in the inbox; the outcome is read back off the session messages.
export const summarize = Effect.fn("OpenCode.summarize")(function* (
  base: string,
  session: string,
  password?: string | null,
) {
  const what = `POST /api/session/${session}/compact`;
  yield* send(
    what,
    HttpClientRequest.post(`${base}/api/session/${session}/compact`).pipe(
      HttpClientRequest.bodyJsonUnsafe({}),
    ),
    password,
    COMPACT_MS,
  );
});

export const interruptSession = Effect.fn("OpenCode.interruptSession")(function* (
  base: string,
  session: string,
  password?: string | null,
) {
  const what = `POST /api/session/${session}/interrupt`;
  yield* send(what, HttpClientRequest.post(`${base}/api/session/${session}/interrupt`), password);
});

export const replyPermission = Effect.fn("OpenCode.replyPermission")(function* (
  base: string,
  session: string,
  requestId: string,
  decision: "once" | "always" | "reject",
  password?: string | null,
) {
  const what = `POST /api/session/${session}/permission/${requestId}/reply`;
  yield* send(
    what,
    HttpClientRequest.post(`${base}/api/session/${session}/permission/${requestId}/reply`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ decision }),
    ),
    password,
  );
});

export type CompactionState =
  | { readonly kind: "none" }
  | { readonly kind: "done"; readonly id: string }
  | { readonly kind: "failed"; readonly id: string; readonly reason: string };

export function compactionAfter(all: ReadonlyArray<OpenCodeMessage>, before: ReadonlySet<string>) {
  const mine = Arr.filter(
    all,
    (message) => message.type === COMPACTION_TYPE && !before.has(message.id),
  ).at(-1);
  if (!mine) {
    const returned: CompactionState = { kind: "none" };
    return returned;
  }
  const { id, error, status } = mine;
  if (status === "failed" || (error !== undefined && error !== null)) {
    const returned: CompactionState = { kind: "failed", id, reason: describe(error) };
    return returned;
  }
  if (status !== "completed") {
    const returned: CompactionState = { kind: "none" };
    return returned;
  }
  const returned: CompactionState = { kind: "done", id };
  return returned;
}

const MessageError = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Struct({ message: Schema.optionalKey(Schema.String) })),
});
const decodeMessageError = Schema.decodeUnknownOption(MessageError);

function describe(error: OpenCodeMessage["error"]) {
  const named = decodeMessageError(error);
  if (named._tag === "None") {
    return "the compaction reported an error";
  }
  return (
    named.value.message ??
    named.value.data?.message ??
    named.value.type ??
    named.value.name ??
    "the compaction reported an error"
  );
}

export function compactionIds(all: ReadonlyArray<OpenCodeMessage>) {
  return Arr.map(
    Arr.filter(all, (message) => message.type === COMPACTION_TYPE),
    (message) => message.id,
  );
}
