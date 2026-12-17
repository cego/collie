import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { Effect, FileSystem, Option, Path, Result, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { CommandLine } from "effect/process";
import type { ChildProcessSpawner } from "effect/process";
import { carriedDelivery } from "./dispatcher";
import { stringifyJson } from "./json";
import { currentPid, withLock } from "./lock";
import { tellHost } from "./tell-host";
import { isJsonObject, isString } from "./schema";
import type { JsonObject } from "./schema";

const AGY_HOOK_COMMAND = String.raw`if [ -n "$COLLIE_AGY_HOOK" ]; then exec "$COLLIE_AGY_HOOK"; else printf '{}\n'; fi`;

// WARNING: Never register PreToolUse globally; agy < 1.5.32 denies every tool call on "{}" and PreInvocation/PostToolUse already emit "working".
export const COLLIE_AGY_HOOKS = {
  SessionStart: [{ type: "command", command: AGY_HOOK_COMMAND }],
  PreInvocation: [{ type: "command", command: AGY_HOOK_COMMAND }],
  PostInvocation: [{ type: "command", command: AGY_HOOK_COMMAND }],
  PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: AGY_HOOK_COMMAND }] }],
  Stop: [{ type: "command", command: AGY_HOOK_COMMAND }],
};

export const COLLIE_AGY_MCP_ENTRY = {
  command: "sh",
  args: ["-c", 'if [ -n "$COLLIE_AGY_MCP" ]; then exec "$COLLIE_AGY_MCP"; fi'],
};

export const COLLIE_AGY_AUTO_ALLOW: ReadonlyArray<string> = [
  "mcp(collie/*)",
  "command(find)",
  "command(cat)",
  "command(head)",
  "command(tail)",
  "command(ls)",
  "command(wc)",
  "command(file)",
  "command(stat)",
  "command(which)",
  "command(type)",
  "command(tree)",
  "command(du)",
  "command(df)",
  "command(pwd)",
  "command(env)",
  "command(printenv)",
  "command(echo)",
  "command(rg)",
  "command(grep)",
  "command(sed)",
  "command(awk)",
  "command(sort)",
  "command(uniq)",
  "command(cut)",
  "command(tr)",
  "command(jq)",
  "command(yq)",
  "command(diff)",
  "command(readlink)",
  "command(realpath)",
  "command(basename)",
  "command(dirname)",
  "command(xargs)",
  "command(tee)",
  "command(mkdir)",
  "command(cp)",
  "command(mv)",
  "command(touch)",
  "command(chmod)",
  "command(mktemp)",
  "command(git)",
  "command(glab)",
  "command(gh)",
  "command(collie)",
  "command(herdr)",
  "command(hc)",
  "command(bun)",
  "command(npm)",
  "command(npx)",
  "command(pnpm)",
  "command(yarn)",
  "command(node)",
  "command(tsx)",
  "command(tsc)",
  "command(tsrs)",
  "command(oxlint)",
  "command(oxfmt)",
  "command(vitest)",
  "command(playwright)",
  "command(cargo)",
  "command(rustc)",
  "command(rustup)",
  "command(go)",
  "command(python3)",
  "command(pytest)",
  "command(uv)",
  "command(php)",
  "command(composer)",
  "command(make)",
  "command(mise)",
  "command(sh)",
  "command(bash)",
  "command(kubectl)",
  "command(helm)",
  "command(minikube)",
  "command(docker)",
];

const AgySettingsSchema = Schema.fromJsonString(
  Schema.Struct({
    agentMode: Schema.optionalKey(Schema.String),
    toolPermission: Schema.optionalKey(Schema.String),
    permissions: Schema.optionalKey(
      Schema.Struct({
        disableBypassPermissionsMode: Schema.optionalKey(Schema.String),
        allow: Schema.optionalKey(Schema.Array(Schema.String)),
        deny: Schema.optionalKey(Schema.Array(Schema.String)),
        ask: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  }),
);
const decodeAgySettings = Schema.decodeUnknownOption(AgySettingsSchema);

// WARNING: Organisation policies or user auto-mode config forbid bypass, so Collie falls back cleanly to --mode auto.
export const agyForbidsBypass = Effect.fn("Antigravity.forbidsBypass")(function* (
  home: string,
  managedDir = "/etc/antigravity",
) {
  const fs = yield* FileSystem.FileSystem;
  const managedFile = `${managedDir}/managed-settings.json`;
  const managedText = yield* fs.readFileString(managedFile).pipe(Effect.orElseSucceed(() => ""));
  const managed = decodeAgySettings(managedText);
  if (
    Option.isSome(managed) &&
    (managed.value.permissions?.disableBypassPermissionsMode === "disable" ||
      managed.value.agentMode === "auto" ||
      managed.value.toolPermission === "request-review" ||
      managed.value.toolPermission === "proceed-in-sandbox")
  ) {
    return true;
  }
  const userFile = `${home}/.gemini/antigravity-cli/settings.json`;
  const userText = yield* fs.readFileString(userFile).pipe(Effect.orElseSucceed(() => ""));
  const user = decodeAgySettings(userText);
  if (Option.isNone(user)) {
    return false;
  }
  return (
    user.value.permissions?.disableBypassPermissionsMode === "disable" ||
    user.value.agentMode === "auto" ||
    user.value.toolPermission === "request-review" ||
    user.value.toolPermission === "proceed-in-sandbox"
  );
});

export const agyAutoSettings = Effect.fn("Antigravity.autoSettings")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const userFile = `${home}/.gemini/antigravity-cli/settings.json`;
  const userText = yield* fs.readFileString(userFile).pipe(Effect.orElseSucceed(() => ""));
  const user = decodeAgySettings(userText);
  const existing = Option.isSome(user) ? user.value.permissions : undefined;
  const allow = Arr.dedupe([...(existing?.allow ?? []), ...COLLIE_AGY_AUTO_ALLOW]);
  return {
    permissions: {
      allow,
      ...(existing?.deny !== undefined && { deny: existing.deny }),
      ...(existing?.ask !== undefined && { ask: existing.ask }),
    },
  };
});

// WARNING: agy 1.5.32 fires SessionStart only when the first prompt is submitted, not when the TUI draws its prompt.
const AGY_PROMPT_BOX = /─{10,}\r?\n>[^\n]*\r?\n─{10,}/;

export const agyPromptReady = (screen: string) =>
  AGY_PROMPT_BOX.test(screen) &&
  (Str.includes("? for shortcuts")(screen) || Str.includes("esc to cancel")(screen));

const JsonObjectText = Schema.fromJsonString(Schema.JsonObject);

const mergeGlobalJson = Effect.fn("Antigravity.mergeGlobalJson")(function* (
  file: string,
  update: (current: JsonObject) => JsonObject | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  return yield* withLock(
    `${file}.collie-lock`,
    Effect.void,
    Effect.gen(function* () {
      const exists = yield* fs.exists(file);
      let current: JsonObject = {};
      if (exists) {
        const raw = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => null));
        if (raw === null) {
          return;
        }
        const decoded = Schema.decodeOption(JsonObjectText)(raw);
        if (Option.isNone(decoded)) {
          // WARNING: unreadable user config is always left untouched.
          return;
        }
        current = decoded.value;
      }
      const next = update(current);
      if (next === null) {
        return;
      }
      const encoded = `${stringifyJson(next, 2)}\n`;
      const tmp = `${file}.collie-${yield* currentPid}`;
      yield* fs.writeFileString(tmp, encoded);
      yield* fs.rename(tmp, file);
    }),
  );
});

const isStringArray = Schema.is(Schema.Array(Schema.String));

const posixQuote = (value: string) => `'${pipe(value, Str.replaceAll("'", String.raw`'\''`))}'`;

export function wrapAgyMcpEntry(existing: Schema.Json | undefined) {
  if (existing === undefined) {
    return COLLIE_AGY_MCP_ENTRY;
  }
  if (!isJsonObject(existing)) {
    return null;
  }
  const command = existing["command"];
  if (!isString(command) || command === "") {
    return null;
  }
  const rawArgs = existing["args"];
  const args = isStringArray(rawArgs) ? rawArgs : [];
  if (Arr.some(args, (arg) => pipe(arg, Str.includes("COLLIE_AGY_MCP")))) {
    return null;
  }
  const fallback = Arr.join(Arr.map(Arr.prepend(args, command), posixQuote), " ");
  const script = `if [ -n "$COLLIE_AGY_MCP" ]; then exec "$COLLIE_AGY_MCP"; else exec ${fallback}; fi`;
  const env = existing["env"];
  const wrapped: JsonObject = isJsonObject(env)
    ? { command: "sh", args: ["-c", script], env }
    : { command: "sh", args: ["-c", script] };
  return wrapped;
}

// WARNING: agy --settings rejects hooks and mcpServers, so Collie installs env-gated entries in ~/.gemini/config (strict no-op or fallback to user's collie mcp outside Collie, never touching worktrees).
export const ensureAgyConfig = Effect.fn("Antigravity.ensureAgyConfig")(function* (home: string) {
  const configDir = `${home}/.gemini/config`;
  yield* mergeGlobalJson(`${configDir}/hooks.json`, (current) => {
    const existing = current["collie"];
    if (existing !== undefined && stringifyJson(existing) === stringifyJson(COLLIE_AGY_HOOKS)) {
      return null;
    }
    return { ...current, collie: COLLIE_AGY_HOOKS };
  });
  yield* mergeGlobalJson(`${configDir}/mcp_config.json`, (current) => {
    const servers = isJsonObject(current["mcpServers"]) ? current["mcpServers"] : {};
    const nextEntry = wrapAgyMcpEntry(servers["collie"]);
    if (nextEntry === null) {
      return null;
    }
    const updated: JsonObject = Object.assign({}, servers, { collie: nextEntry });
    return {
      ...current,
      mcpServers: updated,
    };
  });
});

export function agyHookScript(
  self: ReadonlyArray<string>,
  controlDir: string,
  sessionFile: string,
  tty = "/dev/tty",
) {
  const cmd = Result.getOrThrow(
    CommandLine.join([...self, "herdr", "agy-hook", controlDir, sessionFile, tty]),
  );
  return `#!/bin/sh\nexec ${cmd}\n`;
}

export function agyMcpScript(
  self: ReadonlyArray<string>,
  serverEnv: Readonly<Record<string, string>>,
) {
  const exports = Arr.map(Rec.toEntries(serverEnv), ([key, value]) => {
    const quoted = Result.getOrThrow(CommandLine.quote(value));
    return `export ${key}=${quoted}`;
  });
  const cmd = Result.getOrThrow(CommandLine.join([...self, "mcp"]));
  return `#!/bin/sh\n${Arr.join([...exports, `exec ${cmd}`], "\n")}\n`;
}

export const agyTranscriptPath = (home: string, sessionId: string) =>
  `${home}/.gemini/antigravity-cli/brain/${sessionId}/.system_generated/logs/transcript.jsonl`;

const AgyTranscriptEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      step_index: Schema.optionalKey(Schema.Finite),
      type: Schema.optionalKey(Schema.String),
      created_at: Schema.optionalKey(Schema.String),
      input_tokens: Schema.optionalKey(Schema.Finite),
      cache_read_tokens: Schema.optionalKey(Schema.Finite),
    }),
  ),
);

export function agyContextTokens(text: string) {
  let latest: number | null = null;
  for (const line of Str.split(text, "\n")) {
    if (Str.trim(line) === "") {
      continue;
    }
    const decoded = AgyTranscriptEntry(line);
    if (Option.isNone(decoded)) {
      continue;
    }
    const entry = decoded.value;
    if (entry.input_tokens !== undefined) {
      latest = entry.input_tokens + (entry.cache_read_tokens ?? 0);
    }
  }
  return latest;
}

export interface AgyCheckpoint {
  readonly step: number;
  readonly at: string;
}

export function agyCheckpoints(text: string) {
  const found: Array<AgyCheckpoint> = [];
  for (const line of Str.split(text, "\n")) {
    if (Str.trim(line) === "") {
      continue;
    }
    const decoded = AgyTranscriptEntry(line);
    if (Option.isNone(decoded)) {
      continue;
    }
    const entry = decoded.value;
    if (entry.type === "CHECKPOINT" && entry.created_at !== undefined) {
      found.push({ step: entry.step_index ?? found.length, at: entry.created_at });
    }
  }
  return found;
}

const AgyHookPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      conversationId: Schema.optionalKey(Schema.String),
      hookEventName: Schema.optionalKey(Schema.String),
      transcriptPath: Schema.optionalKey(Schema.String),
      error: Schema.optionalKey(Schema.String),
      fullyIdle: Schema.optionalKey(Schema.Boolean),
      terminationReason: Schema.optionalKey(Schema.String),
      invocationNum: Schema.optionalKey(Schema.Finite),
      lastUserInput: Schema.optionalKey(Schema.String),
    }),
  ),
);

const AGY_USAGE_LIMIT = /usage limit|usage_limit|quota|rate.?limit/i;

export interface AgyTelemetrySink {
  readonly writeEvent: (
    dir: string,
    event: {
      readonly session: string | null;
      readonly kind: "session" | "usage" | "submit" | "out" | "stopped" | "settled";
      readonly tokens?: number | null;
      readonly delivery?: string;
      readonly reason?: string;
      readonly transcript?: string;
    },
  ) => Effect.Effect<
    void,
    PlatformError | Schema.SchemaError,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >;
}

const reportOsc = (tty: string, state: string) =>
  tty === ""
    ? Effect.void
    : FileSystem.FileSystem.use((fs) =>
        fs.writeFileString(tty, `\u001b]7501;state=${state}:app=agy\u001b\\`, { flag: "a" }),
      ).pipe(Effect.ignore);

const captureSession = Effect.fn("Antigravity.captureSession")(function* (
  sessionFile: string,
  conversationId: string,
) {
  if (sessionFile === "" || conversationId === "") {
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(sessionFile).pipe(Effect.orElseSucceed(() => false))) {
    return;
  }
  const tmp = `${sessionFile}.${process.pid}`;
  yield* fs.writeFileString(tmp, conversationId).pipe(Effect.ignore);
  yield* fs.rename(tmp, sessionFile).pipe(Effect.ignore);
});

const resolveTranscript = Effect.fn("Antigravity.resolveTranscript")(function* (
  transcriptPath: string | undefined,
) {
  if (transcriptPath === undefined || transcriptPath === "") {
    return undefined;
  }
  const fs = yield* FileSystem.FileSystem;
  if (pipe(transcriptPath, Str.endsWith("transcript_full.jsonl"))) {
    const compact = `${pipe(transcriptPath, Str.slice(0, -"transcript_full.jsonl".length))}transcript.jsonl`;
    if (yield* fs.exists(compact).pipe(Effect.orElseSucceed(() => false))) {
      return compact;
    }
  }
  return transcriptPath;
});

export const recordAgyEvent = Effect.fn("Antigravity.recordAgyEvent")(function* (
  controlDir: string,
  sessionFile: string,
  tty: string,
  stdin: string,
  sink: AgyTelemetrySink,
) {
  const decoded = AgyHookPayload(stdin);
  if (Option.isNone(decoded)) {
    return "{}";
  }
  const payload = decoded.value;
  const session = payload.conversationId ?? null;
  if (session !== null) {
    yield* captureSession(sessionFile, session);
  }
  const event = payload.hookEventName;
  const transcript = yield* resolveTranscript(payload.transcriptPath);
  const sampleTokens = Effect.gen(function* () {
    if (transcript === undefined) {
      return null;
    }
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(transcript).pipe(Effect.orElseSucceed(() => ""));
    return text === "" ? null : agyContextTokens(text);
  });

  if (event === "SessionStart") {
    yield* reportOsc(tty, "idle");
    if (controlDir !== "") {
      yield* sink
        .writeEvent(controlDir, {
          session,
          kind: "session",
          ...(transcript !== undefined && { transcript }),
        })
        .pipe(Effect.ignore);
    }
    return "{}";
  }

  if (event === "PreInvocation") {
    yield* reportOsc(tty, "working");
    if (controlDir !== "" && (payload.invocationNum ?? 0) === 0) {
      const prompt = payload.lastUserInput ?? "";
      const delivery = carriedDelivery(prompt);
      yield* sink
        .writeEvent(
          controlDir,
          delivery === null
            ? { session, kind: "submit", reason: "external" }
            : { session, kind: "submit", reason: "collie", delivery },
        )
        .pipe(Effect.ignore);
      if (delivery === null) {
        const path = yield* Path.Path;
        yield* tellHost(
          path.dirname(path.dirname(controlDir)),
          [path.join(controlDir, "events.jsonl")],
          true,
        ).pipe(Effect.ignore);
      }
    }
    return "{}";
  }

  if (event === "PreToolUse") {
    yield* reportOsc(tty, "working");
    return '{"decision":"allow"}';
  }

  if (event === "PostToolUse") {
    yield* reportOsc(tty, "working");
    return "{}";
  }

  if (event === "PostInvocation") {
    yield* reportOsc(tty, "working");
    if (controlDir !== "") {
      const tokens = yield* sampleTokens;
      yield* sink
        .writeEvent(controlDir, {
          session,
          kind: "usage",
          tokens,
          ...(transcript !== undefined && { transcript }),
        })
        .pipe(Effect.ignore);
    }
    return "{}";
  }

  if (event === "Stop") {
    const error = payload.error ?? "";
    const errored = payload.terminationReason === "ERROR" || error !== "";
    if (errored) {
      yield* reportOsc(tty, "error");
    } else if (payload.fullyIdle !== false) {
      yield* reportOsc(tty, "idle");
    } else {
      yield* reportOsc(tty, "working");
    }
    if (controlDir !== "") {
      const tokens = yield* sampleTokens;
      yield* sink
        .writeEvent(controlDir, {
          session,
          kind: "usage",
          tokens,
          ...(transcript !== undefined && { transcript }),
        })
        .pipe(Effect.ignore);
      if (errored) {
        const reason = error || payload.terminationReason || "error";
        const isOut = AGY_USAGE_LIMIT.test(reason) && !/overloaded/i.test(reason);
        yield* sink
          .writeEvent(controlDir, {
            session,
            kind: isOut ? "out" : "stopped",
            reason,
            ...(transcript !== undefined && { transcript }),
          })
          .pipe(Effect.ignore);
      } else if (payload.fullyIdle !== false) {
        yield* sink
          .writeEvent(controlDir, {
            session,
            kind: "settled",
            ...(transcript !== undefined && { transcript }),
          })
          .pipe(Effect.ignore);
      }
    }
    return "{}";
  }

  return "{}";
});
