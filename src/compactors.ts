import * as Num from "effect/Number";
import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { pipe } from "effect/Function";
import {
  Cache,
  Cause,
  Clock,
  Config,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Result,
  Order,
  Schema,
  flow,
} from "effect";
import type { PlatformError } from "effect/PlatformError";
import type { Source } from "./usage-ledger-model";
import { ChildProcess, ChildProcessSpawner, CommandLine } from "effect/process";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  agentThreads,
  askedQuestions,
  compactionItems,
  invalidateBoundThread,
  interruptTurn,
  runningTurns,
  currentContext as codexContext,
  startCompaction,
  turnOutcome,
  withBoundThread,
  withCodex,
  codexReachable,
} from "./codex";
import {
  compactionAfter,
  compactionIds,
  currentContext,
  interruptSession,
  messages as openCodeMessages,
  sessionIsHere,
  summarize,
  createSession,
} from "./opencode";
import { current, isFull, resetPhrase, StatusLineLimits, statusLineWindows } from "./usage-model";
import type { StatusSample } from "./usage-model";
import { CONTROL_DIR, Unsubmitted, readControl } from "./compaction";
import type {
  CompactionPort,
  CompactionPorts,
  AgentContext,
  LaunchContext,
  ReadyContext,
  StopTarget,
  SeenProcess,
  Stopped,
} from "./compaction";
import {
  processOf,
  processAbsent,
  readsSessions,
  sessionOf,
  stillRunning,
  terminate,
} from "./processes";
import type { ProcessInfo } from "./processes";
import { holderLives, hostLockOf, lockHolder, withLock } from "./lock";
import { tellHost } from "./tell-host";
import { carriedDelivery } from "./dispatcher";
import { epochMs } from "./time";
import { stringifyJson } from "./json";
import { harnessAgainAfter, untilHarness } from "./syncers/harness";
import { untilProcesses } from "./syncers/processes";

const submitCompaction = Effect.fn("Compactors.submitCompaction")(function* (
  ctx: AgentContext,
  requestId: string,
  text: string,
) {
  const outcome = yield* ctx.channel.submit(text, {
    run: ctx.run,
    cause: { kind: "compaction", ref: requestId },
    mode: "boundary",
    intentVersion: 0,
    attempt: 1,
    requestId,
  });
  if (outcome.ok) {
    return outcome.submission ?? null;
  }
  if (outcome.reason === "unknown") {
    return null;
  }
  if (outcome.reason === "failed") {
    return yield* new Submitting({ message: outcome.detail, cause: outcome });
  }
  return yield* new Unsubmitted({ message: outcome.detail, cause: outcome });
});
import { harnessBinary } from "./harness";
import { agyCheckpoints, agyContextTokens, agyPromptReady, agyTranscriptPath } from "./antigravity";
import { selfCommand } from "./env";
import { shell } from "./mr";
import { reason } from "./naming";
import { isToStandard, questionRepair } from "./question-standard";
import type { JsonObject } from "./schema";

// WARNING: the gate refuses an older release; a launch that installs controls an older release ignores would be an unmanaged agent wearing a managed record.
export const VERIFIED_VERSIONS: ReadonlyMap<string, string> = new Map([
  ["claude", "2.1.263"],
  ["codex", "0.162.0"],
  ["opencode", "2.5.1"],
  ["pi", "0.87.1"],
  ["antigravity", "1.5.31"],
]);

const TELEMETRY = "events.jsonl";
const TELEMETRY_LOCK = "events.lock";
// WARNING: appended so a writer that could not record can say so; absence in a file reads as nothing having happened.
const LOSSES = "events.lost";
const TELEMETRY_CLAIMS = 200;

const EventSchema = Schema.Struct({
  at: Schema.Finite,
  session: Schema.NullOr(Schema.String),
  kind: Schema.Literals([
    "session",
    "usage",
    "start",
    "done",
    "failed",
    "auto",
    "submit",
    "out",
    "stopped",
    "settled",
  ]),
  tokens: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  request: Schema.optionalKey(Schema.String),
  delivery: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  // WARNING: Claude's PostCompact carries no marker, so a completion is told from its start by position.
  phase: Schema.optionalKey(Schema.Literals(["pre", "post"])),
  // WARNING: Codex's compaction endpoint takes only a thread, so this before-list supplies the correlation.
  items: Schema.optionalKey(Schema.Array(Schema.String)),
  limits: Schema.optionalKey(StatusLineLimits),
  transcript: Schema.optionalKey(Schema.String),
});
interface TelemetryEvent extends Schema.Schema.Type<typeof EventSchema> {}
const EventJson = Schema.fromJsonString(EventSchema);
const decodeEvent = Schema.decodeUnknownOption(EventJson);
const encodeEvent = flow(Schema.encodeResult(EventJson), Result.getOrThrow);

const LossJson = Schema.fromJsonString(Schema.Struct({ at: Schema.Finite }));
const decodeLoss = Schema.decodeUnknownOption(LossJson);
const encodeLoss = flow(Schema.encodeResult(LossJson), Result.getOrThrow);

// WARNING: a correlation that reads absence cannot answer from a file with a hole in it.
const lostSince = Effect.fn("Compactors.lostSince")(function* (dir: string, since: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dir, LOSSES);
  if (!(yield* fs.exists(file))) {
    return false;
  }
  const lines = yield* fs.readFileString(file);
  return Arr.some(Str.split(lines, "\n"), (line) => {
    const decoded = decodeLoss(line);
    return decoded._tag === "Some" && decoded.value.at >= since;
  });
});

// WARNING: keyed by the file's identity, not by the host's own writes: hooks and status lines in other processes write it too.
const readEventsCache = new Map<
  string,
  {
    readonly identity: string;
    readonly events: Deferred.Deferred<ReadonlyArray<TelemetryEvent>, PlatformError>;
  }
>();
const READ_EVENTS_AGENTS = 256;

const decodeBound = (text: string) => {
  const decoded = Arr.getSomes(Arr.map(Str.split(text, "\n"), (line) => decodeEvent(line)));
  const bound = Option.getOrUndefined(Arr.findLast(decoded, (event) => event.kind === "session"));
  const events: ReadonlyArray<TelemetryEvent> =
    bound === undefined ? [] : Arr.filter(decoded, (event) => event.session === bound.session);
  return events;
};

// WARNING: the newest session line binds; an older session's samples and outcomes are stale, not merely old.
const readEvents: (
  dir: string,
) => Effect.Effect<
  ReadonlyArray<TelemetryEvent>,
  PlatformError,
  FileSystem.FileSystem | Path.Path
> = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dir, TELEMETRY);
  const info = yield* fs.stat(file).pipe(
    Effect.asSome,
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
  );
  if (Option.isNone(info)) {
    readEventsCache.delete(dir);
    return [];
  }
  const identity = `${Option.getOrUndefined(info.value.ino)}:${Option.getOrUndefined(Option.map(info.value.mtime, (at) => at.getTime()))}:${info.value.size}`;
  const known = readEventsCache.get(dir);
  readEventsCache.delete(dir);
  if (known?.identity === identity) {
    readEventsCache.set(dir, known);
    return yield* Deferred.await(known.events).pipe(Effect.catchCause(() => readEvents(dir)));
  }
  const entry = {
    identity,
    events: Deferred.makeUnsafe<ReadonlyArray<TelemetryEvent>, PlatformError>(),
  };
  readEventsCache.set(dir, entry);
  const oldest = readEventsCache.keys().next().value;
  if (readEventsCache.size > READ_EVENTS_AGENTS && oldest !== undefined) {
    readEventsCache.delete(oldest);
  }
  return yield* fs.readFileString(file).pipe(
    Effect.map(decodeBound),
    Effect.onExit((exit) =>
      Effect.andThen(
        Effect.sync(() => {
          if (!Exit.isSuccess(exit) && readEventsCache.get(dir) === entry) {
            readEventsCache.delete(dir);
          }
        }),
        Deferred.done(entry.events, exit),
      ),
    ),
  );
});

// WARNING: a status line writes on every event, so an append-only file would be tens of thousands of lines by lunchtime.
export const KEEP_LINES = 200;

const KEEP_LIFECYCLE = 6;

function protectedLines(lines: ReadonlyArray<string>) {
  const keep = new Set<number>();
  let lifecycle = 0;
  let bound = false;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const decoded = decodeEvent(lines[i]!);
    if (decoded._tag !== "Some") {
      continue;
    }
    const kind = decoded.value.kind;
    if (kind === "session") {
      if (bound) {
        continue;
      }
      bound = true;
    } else if (
      kind === "usage" ||
      kind === "submit" ||
      kind === "settled" ||
      lifecycle === KEEP_LIFECYCLE
    ) {
      continue;
    } else {
      lifecycle += 1;
    }
    keep.add(i);
  }
  const returned: ReadonlySet<number> = keep;
  return returned;
}

function trimmed(lines: ReadonlyArray<string>, room: number) {
  if (lines.length <= room) {
    const returned: ReadonlyArray<string> = lines;
    return returned;
  }
  let excess = lines.length - room;
  const keep = protectedLines(lines);
  const kept = Arr.filter(lines, (line, at) => {
    if (excess === 0 || keep.has(at)) {
      return true;
    }
    excess -= 1;
    return false;
  });
  const returned: ReadonlyArray<string> = kept.length > room ? kept.slice(-room) : kept;
  return returned;
}

// WARNING: read-slice-write because the cap is the point; under the agent's lock because several processes write the same file.
export const writeEvent = Effect.fn("Compactors.writeEvent")(function* (
  dir: string,
  written: Omit<TelemetryEvent, "at">,
) {
  const event: TelemetryEvent = { ...written, at: yield* Clock.currentTimeMillis };
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dir, TELEMETRY);
  yield* fs.makeDirectory(dir, { recursive: true });
  const line = encodeEvent(event);
  yield* withLock(
    path.join(dir, TELEMETRY_LOCK),
    // WARNING: nothing goes into the telemetry outside the lock; the holder's snapshot would overwrite it.
    fs.writeFileString(path.join(dir, LOSSES), `${encodeLoss({ at: event.at })}\n`, {
      flag: "a",
    }),
    Effect.gen(function* () {
      const existing = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : "";
      const older = trimmed(
        Arr.filter(Str.split(existing, "\n"), (text) => Str.trim(text) !== ""),
        KEEP_LINES - 2,
      );
      // WARNING: read from what survives the trim, so a binding the cap removed is put back by this write.
      const bound = boundSession(older);
      const rebinds = bound !== event.session && event.kind !== "session";
      const session = rebinds
        ? [encodeEvent({ at: event.at, session: event.session, kind: "session" })]
        : [];
      yield* fs.writeFileString(file, `${Arr.join([...older, ...session, line], "\n")}\n`);
      readEventsCache.delete(dir);
    }),
    TELEMETRY_CLAIMS,
  );
});

function boundSession(lines: ReadonlyArray<string>) {
  for (const line of [...lines].reverse()) {
    const decoded = decodeEvent(line);
    if (decoded._tag === "Some" && decoded.value.kind === "session") {
      const returned: string | null | undefined = decoded.value.session;
      return returned;
    }
  }
  const returned: string | null | undefined = undefined;
  return returned;
}

const reported = (ctx: ReadyContext) =>
  readEvents(ctx.dir).pipe(
    Effect.map((events) => events.length > 0),
    Effect.orElseSucceed(() => false),
  );

const latestUsage = Effect.fnUntraced(function* (dir: string) {
  const events = yield* readEvents(dir);
  return Arr.filter(events, (event) => event.kind === "usage").at(-1)?.tokens ?? null;
});

const outcomeOf = Effect.fn("Compactors.outcomeOf")(function* (dir: string, requestId: string) {
  const events = yield* readEvents(dir);
  const mine = Arr.filter(events, (event) => event.request === requestId);
  if (Arr.some(mine, (event) => event.kind === "done")) {
    return { kind: "success" } as const;
  }
  const failed = Option.getOrUndefined(Arr.findFirst(mine, (event) => event.kind === "failed"));
  if (failed) {
    return { kind: "failure", reason: failed.message ?? "the harness reported an error" } as const;
  }
  return null;
});

export function atLeast(installed: string, wanted: string) {
  const parts = (text: string) =>
    Arr.map(
      Str.split(/(\d+(?:\.\d+)*)/.exec(text)?.[1] ?? "", "."),
      (n) => Number.parseInt(n, 10) || 0,
    );
  const have = parts(installed);
  const need = parts(wanted);
  for (let i = 0; i < Math.max(have.length, need.length); i++) {
    const [h, n] = [have[i] ?? 0, need[i] ?? 0];
    if (h !== n) {
      return h > n;
    }
  }
  return true;
}

const FAILED_PROBE_TTL = Duration.minutes(1);

export class HarnessVersionError extends Data.TaggedError("HarnessVersionError")<{
  readonly harness: string;
  readonly message: string;
}> {}

const versions = Effect.runSync(
  Cache.makeWith(
    (harness: string) =>
      shell(harnessBinary(harness), ["--version"], process.cwd()).pipe(
        Effect.flatMap(({ code, stdout }) =>
          code === 0
            ? Effect.succeed(
                Option.getOrUndefined(
                  Option.map(
                    Option.fromNullishOr(Str.split(Str.trim(stdout), "\n").at(-1)),
                    (present) => Str.trim(present),
                  ),
                ) ?? "",
              )
            : Effect.fail(
                new HarnessVersionError({
                  harness,
                  message: `cannot ask ${harness} its version (exit ${code})`,
                }),
              ),
        ),
      ),
    {
      capacity: VERIFIED_VERSIONS.size,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : FAILED_PROBE_TTL),
      requireServicesAt: "lookup",
    },
  ),
);

// WARNING: unknown is never treated as new enough; a gate that guessed would be no gate.
export const installedVersion = Effect.fn("Compactors.installedVersion")(function* (
  harness: string,
) {
  const { code, stdout } = yield* shell(harnessBinary(harness), ["--version"], process.cwd()).pipe(
    Effect.orElseSucceed(() => ({
      code: 1,
      stdout: "",
      stderr: "",
    })),
  );
  if (code !== 0) {
    return null;
  }
  return (
    Option.getOrUndefined(
      Option.map(Option.fromNullishOr(Str.split(Str.trim(stdout), "\n").at(-1)), (present_) =>
        Str.trim(present_),
      ),
    ) || null
  );
});

const gateVersion = Effect.fn("Compactors.gateVersion")(function* (harness: string) {
  const wanted = VERIFIED_VERSIONS.get(harness);
  if (!wanted) {
    return;
  }
  const installed = yield* Cache.get(versions, harness);
  if (!atLeast(installed, wanted)) {
    return yield* new HarnessVersionError({
      harness,
      message: `${harness} ${installed || "(no version)"} is older than the ${wanted} its compaction controls support`,
    });
  }
});

// WARNING: loaded with -e, not written into ~/.pi, which would load into every Pi the human starts.
function piExtension(file: string) {
  return `// Generated by Collie for one agent. Do not edit: it is rewritten at launch.
import { readFileSync, writeFileSync } from "node:fs";

const FILE = ${stringifyJson(file)};
const KEEP = ${KEEP_LINES};
const KEEP_LIFECYCLE = ${KEEP_LIFECYCLE};
const USAGE_LIMIT = /usage limit|usage_limit|exceeded your current quota/i;

export default function (pi) {
  let session = null;

  const kindOf = (line) => {
    try {
      return JSON.parse(line).kind;
    } catch {
      return undefined;
    }
  };

  // The newest identity line and the newest few compaction events, which is what a
  // waiting Run polls for: the cap drops the oldest of everything else instead.
  const protect = (lines) => {
    const keep = new Set();
    let lifecycle = 0;
    let bound = false;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const kind = kindOf(lines[i]);
      if (kind === "session") {
        if (bound) continue;
        bound = true;
      } else if (
        kind === undefined ||
        kind === "usage" ||
        kind === "submit" ||
        kind === "settled" ||
        lifecycle === KEEP_LIFECYCLE
      ) {
        continue;
      } else lifecycle += 1;
      keep.add(i);
    }
    return keep;
  };

  // Read-slice-write rather than append, so one agent's telemetry stays bounded
  // however long it runs: only the newest sample and the current attempt are read.
  const write = (event) => {
    try {
      let kept = [];
      try {
        kept = readFileSync(FILE, "utf8").split("\\n").filter((line) => line.trim() !== "");
      } catch {
        // Nothing written yet.
      }
      let excess = kept.length - (KEEP - 1);
      if (excess > 0) {
        const keep = protect(kept);
        kept = kept.filter((line, at) => {
          if (excess === 0 || keep.has(at)) return true;
          excess -= 1;
          return false;
        });
        kept = kept.slice(-(KEEP - 1));
      }
      if (event.kind !== "session" && !kept.some((line) => kindOf(line) === "session")) {
        kept.push(JSON.stringify({ at: Date.now(), session, kind: "session" }));
      }
      kept.push(JSON.stringify({ at: Date.now(), session, ...event }));
      writeFileSync(FILE, \`\${kept.join("\\n")}\\n\`);
    } catch {
      // Telemetry is never worth breaking the human's agent for.
    }
  };

  // Pi's own session identity. Written whenever it changes, because a /new or a /resume
  // in this pane leaves every earlier sample describing a context that is gone.
  const bind = (ctx) => {
    const next = ctx.sessionManager.getSessionFile() ?? null;
    if (next === session) return;
    session = next;
    write({ kind: "session" });
  };

  // ctx.getContextUsage() is the estimate Pi's own compaction threshold and footer use.
  // It is undefined before the first assistant response and again after a compaction
  // until the next one, and that is reported as null rather than as zero.
  const sample = (ctx) => {
    bind(ctx);
    const usage = ctx.getContextUsage();
    const tokens = usage && typeof usage.tokens === "number" ? usage.tokens : null;
    write({ kind: "usage", tokens, transcript: ctx.sessionManager.getSessionFile() ?? undefined });
  };

  // How the last turn died, where it did: pi may still retry it until it settles.
  let died = null;
  pi.on("session_start", async (_event, ctx) => sample(ctx));
  // A run's start and its settling bracket the turn, so Collie knows when no stop is coming.
  pi.on("agent_start", async (_event, ctx) => {
    bind(ctx);
    write({ kind: "submit" });
  });
  pi.on("turn_end", async (event, ctx) => {
    sample(ctx);
    // pi does not retry a spent subscription, so an error stop saying so is the end of it.
    const message = event?.message;
    const said = String(message?.errorMessage ?? "");
    const error = message?.stopReason === "error";
    const out = error && USAGE_LIMIT.test(said) && !/overloaded/i.test(said);
    if (out)
      write({ kind: "out", reason: said, transcript: ctx.sessionManager.getSessionFile() ?? undefined });
    died = error && !out ? said : null;
  });
  pi.on("agent_settled", async (event, ctx) => {
    sample(ctx);
    if (died !== null && event?.aborted !== true)
      write({ kind: "stopped", reason: died || undefined, transcript: ctx.sessionManager.getSessionFile() ?? undefined });
    else write({ kind: "settled" });
    died = null;
  });

  // Recorded with their reason and no request id: a threshold or overflow compaction is
  // Pi's own, and must never satisfy a request Collie made.
  pi.on("session_compact", async (event, ctx) => {
    bind(ctx);
    write({ kind: "auto", reason: event.reason });
    sample(ctx);
  });
  pi.on("session_compact_failed", async (event, ctx) => {
    bind(ctx);
    write({ kind: "auto", reason: event.reason, message: event.errorMessage ?? "" });
  });

  pi.registerCommand("collie-compact", {
    description: "Collie: compact this session and report the outcome",
    handler: async (args, ctx) => {
      // The first word: the prompt also carries its delivery token, on a line of its own.
      const request = String(args ?? "").trim().split(/\\s+/)[0] ?? "";
      if (request === "") return;
      bind(ctx);
      write({ kind: "start", request });
      // The callbacks are the correlation: they belong to this call and to no other
      // compaction the session may run.
      ctx.compact({
        onComplete: () => {
          write({ kind: "done", request });
          sample(ctx);
        },
        onError: (error) => {
          write({ kind: "failed", request, message: String(error?.message ?? error) });
        },
      });
    },
  });
}
`;
}

const pi: CompactionPort = {
  gate: gateVersion("pi"),
  install: (ctx) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const extension = path.join(ctx.dir, "collie.ts");
      yield* fs.writeFileString(extension, piExtension(path.join(ctx.dir, TELEMETRY)));
      return { args: ["-e", extension] };
    }),
  usage: (ctx) => latestUsage(ctx.dir),
  records: (ctx) =>
    transcriptsIn(ctx.dir).pipe(
      Effect.map(Arr.map((path) => ({ path, format: "pi", parent: null }) satisfies Source)),
    ),
  ready: reported,
  // WARNING: the human's channel, so a refusal from herdr is a request that never left.
  request: (ctx, requestId) => submitCompaction(ctx, requestId, `/collie-compact ${requestId}`),
  poll: (ctx, requestId) => outcomeOf(ctx.dir, requestId),
  reconcile: (ctx, since) =>
    transcriptCompacted(ctx.dir, since, (line) => line.type === "compaction"),
};

export class Submitting extends Data.TaggedError("Submitting")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const submitting = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new Submitting({ message: reason(cause), cause })));

const beforeSubmitting = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.mapError((cause) =>
      cause instanceof Submitting ? cause : new Unsubmitted({ message: reason(cause), cause }),
    ),
  );

// WARNING: every field optional, so a renamed field makes the sample unavailable rather than crashing the human's status line.
const ClaudePayload = Schema.Struct({
  session_id: Schema.optionalKey(Schema.String),
  hook_event_name: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  error_details: Schema.optionalKey(Schema.String),
  transcript_path: Schema.optionalKey(Schema.String),
  trigger: Schema.optionalKey(Schema.String),
  prompt: Schema.optionalKey(Schema.String),
  custom_instructions: Schema.optionalKey(Schema.NullOr(Schema.String)),
  rate_limits: Schema.optionalKey(Schema.Unknown),
  tool_name: Schema.optionalKey(Schema.String),
  tool_use_id: Schema.optionalKey(Schema.String),
  tool_input: Schema.optionalKey(Schema.Unknown),
  context_window: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        total_input_tokens: Schema.optionalKey(Schema.Finite),
        total_output_tokens: Schema.optionalKey(Schema.Finite),
        used_percentage: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
        // WARNING: null before the first call and after a compaction; a zero there is not a measurement.
        current_usage: Schema.optionalKey(
          Schema.NullOr(Schema.Struct({ input_tokens: Schema.optionalKey(Schema.Finite) })),
        ),
      }),
    ),
  ),
});
const decodeClaudePayload = Schema.decodeUnknownOption(Schema.fromJsonString(ClaudePayload));

export const AgentQuestion = Schema.Struct({
  question: Schema.String,
  header: Schema.optionalKey(Schema.String),
  options: Schema.Array(
    Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) }),
  ),
  multiSelect: Schema.optionalKey(Schema.Boolean),
});
export type AgentQuestion = typeof AgentQuestion.Type;

const AskedQuestions = Schema.Struct({ questions: Schema.NonEmptyArray(AgentQuestion) });
const decodeAsked = Schema.decodeUnknownOption(AskedQuestions);

export const piQuestionTool = (self: ReadonlyArray<string>, dir: string) => {
  const document = Schema.toJsonSchemaDocument(AskedQuestions);
  return {
    name: "ask_user_question",
    label: "Ask the human",
    description:
      'Ask the human one or more questions. Give each at least three options, each with a description of what it leads to, and end exactly one option\'s label with " (Recommended)". The questions go on your Run, and the answers arrive as your next message.',
    // WARNING: a JSON Schema document is JSON.
    parameters: { ...document.schema, $defs: document.definitions } as JsonObject,
    helper: [...self, "herdr", "compaction", dir],
  };
};

export const AskedCall = Schema.Struct({
  at: Schema.Finite,
  session: Schema.NullOr(Schema.String),
  id: Schema.String,
  questions: Schema.Array(AgentQuestion),
  repair: Schema.optionalKey(Schema.Literals(["in-reply", "by-delivery"])),
});
export type AskedCall = typeof AskedCall.Type;

const repairs = (last: AskedCall | undefined, questions: ReadonlyArray<AgentQuestion>) =>
  last?.repair === undefined && !Arr.every(questions, isToStandard);
const encodeAskedCall = flow(
  Schema.encodeResult(Schema.fromJsonString(AskedCall)),
  Result.getOrThrow,
);
const decodeAskedCall = Schema.decodeUnknownOption(Schema.fromJsonString(AskedCall));

// WARNING: the telemetry cap trims lines, so questions live in their own file that the cap leaves alone.
export const QUESTIONS = "questions.jsonl";

const deniedWith = (reason: string) =>
  stringifyJson({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });

const DENIED_QUESTION = deniedWith(
  "Collie has put your question on your Run for a human to answer. End your turn now: the answer will be your next message.",
);

export const UNREPAIRED = "#unrepaired";

export const postUnrepaired = Effect.fn("Compactors.postUnrepaired")(function* (
  dir: string,
  call: AskedCall,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const asked: AskedCall = {
    at: call.at,
    session: call.session,
    id: `${call.id}${UNREPAIRED}`,
    questions: call.questions,
  };
  const file = path.join(dir, QUESTIONS);
  yield* fs.writeFileString(file, `${encodeAskedCall(asked)}\n`, {
    flag: "a",
  });
  questionsRead.delete(file);
  return asked;
});

const questionsRead = new Map<
  string,
  { readonly stamp: string; readonly calls: ReadonlyArray<AskedCall> }
>();

interface LastQuestionPoll {
  readonly at: number;
  readonly endpoint: string | null;
}

const MIN_QUESTION_POLL_MS = 1000;
const QUESTION_POLL_CACHE_MAX = 512;
const questionPollCache = new WeakMap<CompactionPorts, Map<string, LastQuestionPoll>>();

const questionPollCacheFor = (ports: CompactionPorts) => {
  let map = questionPollCache.get(ports);
  if (!map) {
    map = new Map();
    questionPollCache.set(ports, map);
  }
  return map;
};

// WARNING: questions.jsonl is only ever appended to, so its size and mtime say whether it changed.
export const questionsSince = Effect.fnUntraced(function* (dir: string, since: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(dir, QUESTIONS);
  const info = yield* fs.stat(file).pipe(Effect.option);
  if (Option.isNone(info)) {
    questionsRead.delete(file);
    return [];
  }
  const stamp = `${info.value.size}:${Option.getOrUndefined(info.value.mtime)?.getTime()}`;
  const kept = questionsRead.get(file);
  if (kept?.stamp === stamp) {
    return since <= 0 ? kept.calls : Arr.filter(kept.calls, (call) => call.at >= since);
  }
  const text = yield* fs.readFileString(file).pipe(Effect.option);
  if (Option.isNone(text)) {
    return [];
  }
  const calls = Arr.flatMap(Str.split(text.value, "\n"), (line) =>
    Option.toArray(decodeAskedCall(line)),
  );
  questionsRead.set(file, { stamp, calls });
  return since <= 0 ? calls : Arr.filter(calls, (call) => call.at >= since);
});
export const takeHarnessQuestions = Effect.fnUntraced(function* (
  stateDir: string,
  ports: CompactionPorts,
  agent: string,
) {
  const record = yield* readControl(stateDir, agent);
  const read = record === null ? undefined : ports[record.harness]?.questions;
  if (record === null || read === undefined) {
    return;
  }
  const polls = questionPollCacheFor(ports);
  const pollKey = `${stateDir}\0${agent}`;
  const now = yield* Clock.currentTimeMillis;
  const lastPoll = polls.get(pollKey);
  if (
    lastPoll !== undefined &&
    lastPoll.endpoint === record.endpoint &&
    now - lastPoll.at < MIN_QUESTION_POLL_MS
  ) {
    return;
  }
  const result = yield* read(record).pipe(Effect.result);
  if (result._tag === "Failure") {
    return;
  }
  if (polls.size >= QUESTION_POLL_CACHE_MAX) {
    polls.clear();
  }
  polls.set(pollKey, { at: now, endpoint: record.endpoint });
  const asked = result.success;
  if (asked.length === 0) {
    return;
  }
  const recorded = yield* questionsSince(record.dir, 0);
  const known = new Set(Arr.map(recorded, (call) => call.id));
  const fresh = Arr.filter(asked, (call) => !known.has(call.id));
  if (fresh.length === 0) {
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const at = yield* Clock.currentTimeMillis;
  let last = recorded.at(-1);
  const lines = Arr.map(fresh, (call) => {
    const line: AskedCall = repairs(last, call.questions)
      ? { at, session: null, id: call.id, questions: call.questions, repair: "by-delivery" }
      : { at, session: null, id: call.id, questions: call.questions };
    last = line;
    return encodeAskedCall(line);
  });
  const file = path.join(record.dir, QUESTIONS);
  yield* fs.writeFileString(file, `${Arr.join(lines, "\n")}\n`, {
    flag: "a",
  });
  questionsRead.delete(file);
});
const decodeLimits = Schema.decodeUnknownOption(StatusLineLimits);

const newestIn: (text: string) => StatusSample | null = (text) => {
  let newest: StatusSample | null = null;
  for (const line of Str.split(text, "\n")) {
    const event = Option.getOrNull(decodeEvent(line));
    if (event?.limits && (newest === null || event.at > newest.at)) {
      newest = { at: event.at, limits: event.limits };
    }
  }
  return newest;
};

// WARNING: decodes only agents whose telemetry changed by size and mtime; a status line rewrites its file on every event.
export const rateLimitsReader = Effect.fn("Compactors.rateLimitsReader")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(stateDir, CONTROL_DIR);
  const read = new Map<
    string,
    { readonly size: bigint; readonly mtime: number; readonly newest: StatusSample | null }
  >();
  const newestNow = Effect.gen(function* () {
    const agents = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    const present = new Set(agents);
    for (const agent of read.keys()) {
      if (!present.has(agent)) {
        read.delete(agent);
      }
    }
    let newest: StatusSample | null = null;
    for (const agent of agents) {
      const file = path.join(root, agent, TELEMETRY);
      const info = yield* fs.stat(file).pipe(Effect.option);
      if (Option.isNone(info)) {
        read.delete(agent);
        continue;
      }
      const size = BigInt(info.value.size);
      const mtime = Option.match(info.value.mtime, {
        onNone: () => -1,
        onSome: (at) => at.getTime(),
      });
      let known = read.get(agent);
      if (known === undefined || known.size !== size || known.mtime !== mtime) {
        const text = yield* fs.readFileString(file).pipe(Effect.option);
        if (Option.isSome(text)) {
          known = { size, mtime, newest: newestIn(text.value) };
          read.set(agent, known);
        }
      }
      const sample = known?.newest ?? null;
      if (sample !== null && (newest === null || sample.at > newest.at)) {
        newest = sample;
      }
    }
    return newest;
  });
  return { newest: newestNow };
});

export const newestRateLimits = (stateDir: string) =>
  Effect.flatMap(rateLimitsReader(stateDir), (reader) => reader.newest);

// WARNING: Claude's compaction has no request id; its instructions are the one field surviving into a hook, which tells Collie's request from a human's /compact.
const CLAUDE_MARKER = /\(collie:([A-Za-z0-9-]+)\)/;

// WARNING: the opening tag is the only sign, and it is checked before the delivery token, since a task's output can quote one.
const CLAUDE_INJECTED = ["<task-notification>", "<agent-message "];

function claudeInstructions(requestId: string) {
  return `Keep the work in progress, the decisions taken and what is left to do. (collie:${requestId})`;
}

// WARNING: the status-line case must print Claude's line back, or the human's own status bar goes blank.
export const recordClaudeEvent = Effect.fn("Compactors.recordClaudeEvent")(function* (
  dir: string,
  stdin: string,
) {
  const decoded = decodeClaudePayload(stdin);
  if (decoded._tag === "None") {
    return "";
  }
  const payload = decoded.value;
  const session = payload.session_id ?? null;
  const window = payload.context_window ?? null;
  const measured = (window?.current_usage ?? null) !== null;
  const tokens = measured
    ? (window?.total_input_tokens ?? 0) + (window?.total_output_tokens ?? 0)
    : null;

  const event = payload.hook_event_name;
  if (event === "UserPromptSubmit") {
    // WARNING: the prompt is not stored whole; only who submitted it is kept.
    const prompt = payload.prompt ?? "";
    const delivery = carriedDelivery(prompt);
    const injected = Arr.some(CLAUDE_INJECTED, (tag) => pipe(prompt, Str.startsWith(tag)));
    yield* writeEvent(
      dir,
      injected
        ? { session, kind: "submit", reason: "harness" }
        : delivery === null
          ? { session, kind: "submit", reason: "external" }
          : { session, kind: "submit", reason: "collie", delivery },
    );
    if (!injected && delivery === null) {
      const path = yield* Path.Path;
      yield* tellHost(path.dirname(path.dirname(dir)), [path.join(dir, TELEMETRY)], true);
    }
    return "";
  }
  if (event === "PreToolUse") {
    const asked = payload.tool_name === "AskUserQuestion" ? decodeAsked(payload.tool_input) : null;
    if (asked === null || asked._tag === "None") {
      return "";
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const owner = yield* lockHolder(hostLockOf(path.dirname(path.dirname(dir))));
    if (owner === null || !(yield* holderLives(owner))) {
      return "";
    }
    const at = yield* Clock.currentTimeMillis;
    const { questions } = asked.value;
    const repairing = repairs((yield* questionsSince(dir, 0)).at(-1), questions);
    const call: AskedCall = { at, session, id: payload.tool_use_id ?? String(at), questions };
    const line = encodeAskedCall(repairing ? { ...call, repair: "in-reply" } : call);
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(path.join(dir, QUESTIONS), `${line}\n`, { flag: "a" });
    // WARNING: nothing watches the file, so the host must be told for the question to reach the Run.
    yield* tellHost(path.dirname(path.dirname(dir)), [path.join(dir, QUESTIONS)], true);
    return repairing ? deniedWith(questionRepair(questions)) : DENIED_QUESTION;
  }
  const transcript = payload.transcript_path;
  if (event === "StopFailure") {
    // WARNING: StopFailure fires once Claude has given up on the turn; an overload stops nothing.
    const error = payload.error ?? "unknown";
    if (error === "rate_limit" || error === "billing_error") {
      yield* writeEvent(dir, {
        session,
        kind: "out",
        reason: (yield* lastFullWindow(dir)) ?? error,
        ...(transcript && { transcript }),
      });
    } else if (error !== "overloaded") {
      yield* writeEvent(dir, {
        session,
        kind: "stopped",
        reason: payload.error_details ?? error,
        ...(transcript && { transcript }),
      });
    }
    return "";
  }
  if (event === "Stop") {
    yield* writeEvent(dir, { session, kind: "settled" });
    return "";
  }
  if (event === "PreCompact" || event === "PostCompact") {
    const request =
      event === "PreCompact" && payload.trigger === "manual"
        ? CLAUDE_MARKER.exec(payload.custom_instructions ?? "")?.[1]
        : undefined;
    yield* writeEvent(
      dir,
      request
        ? { session, kind: "start", request }
        : {
            session,
            kind: "auto",
            reason: payload.trigger ?? "unknown",
            phase: event === "PreCompact" ? "pre" : "post",
          },
    );
    return "";
  }

  const limits = Option.getOrUndefined(decodeLimits(payload.rate_limits));
  yield* writeEvent(dir, {
    session,
    kind: "usage",
    tokens,
    ...(limits && { limits }),
    ...(transcript && { transcript }),
  });
  const now = yield* Clock.currentTimeMillis;
  const full =
    limits && Arr.some(statusLineWindows(limits), (window) => isFull(current(window, now)));
  const told = Arr.some(
    yield* readEvents(dir).pipe(Effect.orElseSucceed(() => [])),
    (one) => one.kind === "out",
  );
  if (full && !told) {
    yield* writeEvent(dir, {
      session,
      kind: "out",
      reason: (yield* lastFullWindow(dir)) ?? "a window at 100%",
      ...(transcript && { transcript }),
    });
  }
  const percent = window?.used_percentage;
  return percent === null || percent === undefined
    ? "context: not measured yet"
    : `context: ${Math.round(percent)}%`;
});

// WARNING: additional settings, never a rewrite; matched on manual and auto because an automatic compaction invalidates a sample.
export function claudeSettings(dir: string, stopFailure: boolean) {
  const helper = Result.getOrThrow(
    CommandLine.join([...selfCommand(), "herdr", "compaction", dir]),
  );
  const hook = { matcher: "manual|auto", hooks: [{ type: "command", command: helper }] };
  // WARNING: UserPromptSubmit is the only place a submitted turn is visible; with no matcher every submission counts.
  const submitted = { hooks: [{ type: "command", command: helper }] };
  const failed = { hooks: [{ type: "command", command: helper }] };
  return `${stringifyJson(
    {
      statusLine: { type: "command", command: helper },
      hooks: {
        PreCompact: [hook],
        PostCompact: [hook],
        UserPromptSubmit: [submitted],
        // WARNING: Stop or StopFailure ends every turn, so a stop still to come is told from none.
        Stop: [submitted],
        PreToolUse: [{ matcher: "AskUserQuestion", hooks: [{ type: "command", command: helper }] }],
        ...(stopFailure && { StopFailure: [failed] }),
      },
    },
    2,
  )}\n`;
}

// WARNING: PostCompact carries nothing of the request, so completion is correlated by what was absent when Collie asked.
const claudeOutcome = Effect.fn("Compactors.claudeOutcome")(function* (
  dir: string,
  requestId: string,
) {
  const events = yield* readEvents(dir);
  const at = Option.getOrElse(
    Arr.findFirstIndex(events, (event) => event.kind === "start" && event.request === requestId),
    () => -1,
  );
  if (at < 0) {
    return null;
  }
  for (const event of events.slice(at + 1)) {
    if (event.kind !== "auto" || event.reason !== "manual") {
      continue;
    }
    if (event.phase === "pre") {
      return null;
    }
    // WARNING: a hole since the request leaves it unresolved, not a success.
    return (yield* lostSince(dir, events[at]!.at)) ? null : ({ kind: "success" } as const);
  }
  return null;
});

const lastFullWindow = Effect.fn("Compactors.lastFullWindow")(function* (dir: string) {
  const sampled = Option.getOrUndefined(
    Arr.findLast(
      yield* readEvents(dir).pipe(Effect.orElseSucceed(() => [])),
      (one) => one.limits !== undefined,
    ),
  )?.limits;
  const now = yield* Clock.currentTimeMillis;
  const windows = sampled
    ? Arr.map(statusLineWindows(sampled), (window) => current(window, now))
    : [];
  const [busiest] = Arr.sortWith(
    windows,
    (value) => value,
    (a, b) => Num.sign(b.usedPercent - a.usedPercent),
  );
  if (busiest === undefined) {
    return null;
  }
  const reset = busiest.resetsAt === null ? "" : `, ${resetPhrase(busiest.resetsAt, now)}`;
  return `${Str.toLowerCase(busiest.label)} ${Math.round(busiest.usedPercent)}%${reset}`;
});

// WARNING: StopFailure exists only from this Claude Code version; older ones are left to their status line.
const CLAUDE_STOP_FAILURE = "2.1.291";

export const eventsStatusSince = Effect.fnUntraced(function* (dir: string, since: number) {
  const events = yield* readEvents(dir).pipe(Effect.orElseSucceed(() => []));
  let ranOut: { readonly why: string; readonly transcript: string | null } | null = null;
  let stopped: {
    readonly why: string;
    readonly at: number;
    readonly transcript: string | null;
  } | null = null;
  for (let i = events.length - 1; i >= 0 && (ranOut === null || stopped === null); i -= 1) {
    const event = events[i]!;
    if (event.at < since) {
      continue;
    }
    if (ranOut === null && event.kind === "out") {
      ranOut = { why: event.reason ?? "its usage ran out", transcript: event.transcript ?? null };
    } else if (stopped === null && event.kind === "stopped") {
      stopped = {
        why: event.reason ?? "its turn ended on an error",
        at: event.at,
        transcript: event.transcript ?? null,
      };
    }
  }
  return { ranOut, stopped };
});

export const ranOutSince = Effect.fnUntraced(function* (dir: string, since: number) {
  const out = Option.getOrUndefined(
    Arr.findLast(
      yield* readEvents(dir).pipe(Effect.orElseSucceed(() => [])),
      (event) => event.kind === "out" && event.at >= since,
    ),
  );
  return out === undefined
    ? null
    : { why: out.reason ?? "its usage ran out", transcript: out.transcript ?? null };
});

// WARNING: Codex and OpenCode log no stop, so there is nothing to wait for.
const LOGS_TURNS: ReadonlySet<string> = new Set(["claude", "pi", "antigravity"]);

// WARNING: ordered, not timed: the harness stamps its own clock, and a trimmed start reads as not settled.
export const turnSettled = Effect.fnUntraced(function* (dir: string, harness: string) {
  if (!LOGS_TURNS.has(harness)) {
    return true;
  }
  const last = Arr.findLast(
    yield* readEvents(dir).pipe(Effect.orElseSucceed(() => [])),
    (event) => event.kind === "submit" || event.kind === "settled" || event.kind === "stopped",
  );
  return Option.exists(last, (event) => event.kind !== "submit");
});

export const stoppedSince = Effect.fnUntraced(function* (dir: string, since: number, skip = 0) {
  const stopped = Arr.filter(
    yield* readEvents(dir).pipe(Effect.orElseSucceed(() => [])),
    (event) => event.kind === "stopped" && event.at >= since,
  )[skip];
  return stopped === undefined
    ? null
    : {
        why: stopped.reason ?? "its turn ended on an error",
        at: stopped.at,
        transcript: stopped.transcript ?? null,
      };
});

export const transcriptOf = Effect.fnUntraced(function* (stateDir: string, agent: string) {
  const path = yield* Path.Path;
  const events = yield* readEvents(path.join(stateDir, CONTROL_DIR, agent)).pipe(
    Effect.orElseSucceed(() => []),
  );
  return (
    Option.getOrUndefined(Arr.findLast(events, (event) => event.transcript !== undefined))
      ?.transcript ?? null
  );
});

const transcriptsIn = (dir: string) =>
  readEvents(dir).pipe(
    Effect.map((events) =>
      Arr.dedupe(Arr.getSomes(Arr.map(events, (event) => Option.fromNullishOr(event.transcript)))),
    ),
  );

const claudeRecords = Effect.fn("Compactors.claudeRecords")(function* (ctx: AgentContext) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sources: Array<Source> = [];
  for (const transcript of yield* transcriptsIn(ctx.dir)) {
    sources.push({ path: transcript, format: "claude", parent: null });
    const session = path.basename(transcript, ".jsonl");
    const subagents = path.join(path.dirname(transcript), session, "subagents");
    const names = yield* fs.readDirectory(subagents).pipe(Effect.orElseSucceed(() => []));
    for (const name of Arr.sort(names, Order.String)) {
      if (Str.endsWith(".jsonl")(name)) {
        sources.push({ path: path.join(subagents, name), format: "claude", parent: session });
      }
    }
  }
  return sources;
});

// WARNING: this is what settles a request whose completion was lost.
const transcriptCompacted = Effect.fn("Compactors.transcriptCompacted")(function* (
  dir: string,
  since: number,
  boundary: (line: { readonly type?: string; readonly subtype?: string }) => boolean,
) {
  const transcript = Option.getOrUndefined(
    Arr.findLast(yield* readEvents(dir), (event) => event.transcript !== undefined),
  )?.transcript;
  if (transcript === undefined) {
    return { kind: "failure", reason: "it never said where its transcript is" } as const;
  }
  const text = yield* (yield* FileSystem.FileSystem).readFileString(transcript);
  for (const line of Str.split(text, "\n")) {
    const entry = Option.getOrUndefined(decodeTranscriptLine(line));
    if (entry !== undefined && boundary(entry) && epochMs(entry.timestamp) >= since) {
      return { kind: "success" } as const;
    }
  }
  return {
    kind: "failure",
    reason: "its transcript shows no compaction since it was asked for",
  } as const;
});

const decodeTranscriptLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.optionalKey(Schema.String),
      subtype: Schema.optionalKey(Schema.String),
      timestamp: Schema.String,
    }),
  ),
);

const claude: CompactionPort = {
  gate: gateVersion("claude"),
  install: (ctx) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const settings = path.join(ctx.dir, "settings.json");
      const installed = yield* installedVersion("claude");
      const stopFailure = installed !== null && atLeast(installed, CLAUDE_STOP_FAILURE);
      yield* fs.writeFileString(settings, claudeSettings(ctx.dir, stopFailure));
      return { args: ["--settings", settings] };
    }),
  usage: (ctx) => latestUsage(ctx.dir),
  records: claudeRecords,
  // WARNING: the status line is drawn with the REPL, so its first call means the prompt is there.
  ready: reported,
  request: (ctx, requestId) =>
    submitCompaction(ctx, requestId, `/compact ${claudeInstructions(requestId)}`),
  // WARNING: no documented compact-failed hook exists, so poll can only return success or nothing.
  poll: (ctx, requestId) => claudeOutcome(ctx.dir, requestId),
  reconcile: (ctx, since) =>
    transcriptCompacted(
      ctx.dir,
      since,
      (line) => line.type === "system" && line.subtype === "compact_boundary",
    ),
};

export const ServerStartDeadline = Context.Reference<Duration.Duration | null>(
  "collie/ServerStartDeadline",
  { defaultValue: () => null },
);

export const servedEndpoint = Effect.fn("Compactors.servedEndpoint")(function* (opts: {
  cwd: string;
  log: string;
  command: string;
  listening: RegExp;
  startMs: number;
  what: string;
  env?: ReadonlyArray<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  // WARNING: created before the server so the wait never reads a missing file.
  yield* fs.writeFileString(opts.log, "");
  const log = yield* Effect.orDie(Effect.fromResult(CommandLine.quote(opts.log)));
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pid = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "sh",
          ["-c", Arr.join([...(opts.env ?? []), `exec ${opts.command} >${log} 2>&1`], "\n")],
          {
            cwd: opts.cwd,
            extendEnv: true,
            detached: true,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          },
        ),
      );
      // WARNING: unref before the scope closes, or the spawner's finalizer kills the server it just started.
      yield* Effect.asVoid(handle.unref);
      return handle.pid;
    }),
  );

  return yield* Effect.gen(function* () {
    const budget = (yield* ServerStartDeadline) ?? Duration.millis(opts.startMs);
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(budget);
    const said = yield* untilHarness(
      fs.readFileString(opts.log).pipe(Effect.map((log) => opts.listening.exec(log))),
      (said) => said !== null,
      200,
      deadline,
    );
    if (said) {
      return { pid, found: said[1] ?? "" };
    }
    return yield* new Cause.TimeoutError(
      `${opts.what} did not come up within ${opts.startMs}ms — see ${opts.log}`,
    );
  }).pipe(Effect.onError(() => terminate(pid)));
});

// WARNING: a loopback port 0, not a picked port (which races); unix:// binds but nothing sent over it is answered on 0.153.4.
const CODEX_SERVER = "codex app-server";
const CODEX_LOG = "app-server.log";
const CODEX_LISTENING = /ws:\/\/127\.0\.0\.1:(\d+)/;
const CODEX_START_MS = 20_000;

const codexEndpoint = Effect.fn("Compactors.codexEndpoint")(function* (
  ctx: LaunchContext,
  server: string,
) {
  const path = yield* Path.Path;
  const served = yield* servedEndpoint({
    cwd: ctx.cwd,
    log: path.join(ctx.dir, CODEX_LOG),
    command: Arr.join(
      [
        `${server} --listen ws://127.0.0.1:0`,
        ...(yield* Effect.orDie(
          Effect.forEach(ctx.mcp ?? [], (word) => Effect.fromResult(CommandLine.quote(word))),
        )),
      ],
      " ",
    ),
    listening: CODEX_LISTENING,
    startMs: CODEX_START_MS,
    what: "codex app-server",
    env: ctx.env,
  });
  const endpoint = `ws://127.0.0.1:${served.found}`;
  invalidateBoundThread(endpoint);
  return { endpoint, pid: served.pid, command: server };
});

const codexAt = (ctx: ReadyContext) =>
  ctx.endpoint === null
    ? Effect.fail(
        new Cause.NoSuchElementError(`${ctx.agent} has no Codex App Server endpoint recorded`),
      )
    : Effect.succeed(ctx.endpoint);

// WARNING: one SIGTERM only, never SIGKILL; running turns are interrupted first.
const stopCodex = (
  target: StopTarget,
  note: (line: string) => Effect.Effect<void>,
  budgetMs: number,
) =>
  Effect.gen(function* () {
    invalidateBoundThread(target.endpoint);
    const deadline = (yield* Clock.currentTimeMillis) + budgetMs;
    const signalled = [...target.signalled];
    const before = (one: SeenProcess) =>
      Arr.some(signalled, (seen) => seen.pid === one.pid && seen.started === one.started);
    const once = (one: SeenProcess) =>
      before(one)
        ? Effect.void
        : terminate(one.pid).pipe(
            Effect.tap(() =>
              Effect.sync(() => signalled.push({ pid: one.pid, started: one.started })),
            ),
          );
    const server = yield* processOf(target.pid);
    const refused: (why: string) => Stopped = (why) => ({
      state: "failed",
      turns: null,
      reason: why,
      signalled,
      left: [],
      noted: target.noted,
    });
    if (server === null && !(yield* processAbsent(target.pid))) {
      return refused(`pid ${target.pid} is live but its process identity could not be read`);
    }
    if (server === null) {
      return yield* survivors(
        target.pid,
        target.noted,
        null,
        deadline,
        "failed",
        signalled,
        once,
        false,
      );
    }
    if (!pipe(server.command, Str.includes(target.command))) {
      return refused(`pid ${target.pid} is \`${server.command}\`, not \`${target.command}\``);
    }
    if (target.started !== null && server.started !== target.started) {
      return refused(`pid ${target.pid} started at ${server.started}, not ${target.started}`);
    }

    let turns: Stopped["turns"] = null;
    let session: Array<ProcessInfo> = [];
    const noted = [...target.noted];
    let inspected = false;
    let submitted = 0;
    let acknowledged = 0;
    const short: () => Stopped["state"] = () =>
      acknowledged > 0 ? "acknowledged" : submitted > 0 ? "submitted" : "failed";
    const seen: (one: ProcessInfo) => SeenProcess = (one) => ({
      pid: one.pid,
      started: one.started,
    });
    const notQuiet: (reason: string) => Stopped = (reason) => ({
      state: short(),
      turns,
      reason,
      signalled,
      left: Arr.map([server, ...session], seen),
      noted,
    });
    return yield* withCodex(target.endpoint, (client) =>
      Effect.gen(function* () {
        const threads = yield* agentThreads(client, target.cwd);
        const running = Arr.flatMap(threads, (thread) =>
          Arr.map(thread.running, (turn) => ({
            thread: thread.id,
            turn,
            transcript: thread.transcript,
          })),
        );
        turns = running;
        session = yield* sessionOf(target.pid);
        inspected = yield* stillRunning(server);
        for (const one of session) {
          if (!Arr.some(noted, (seen) => seen.pid === one.pid && seen.started === one.started)) {
            noted.push(seen(one));
          }
        }
        const interrupt = (one: (typeof running)[number]) =>
          Effect.gen(function* () {
            const about = `thread ${one.thread} turn ${one.turn}, server ${target.endpoint} pid ${target.pid}${one.transcript === null ? "" : `, transcript ${one.transcript}`}`;
            submitted++;
            yield* note(`${target.agent}: interrupt submitted — ${about}`);
            // WARNING: a refusal is read back rather than believed: the turn may have ended anyway.
            const answered = yield* interruptTurn(client, one.thread, one.turn).pipe(Effect.result);
            if (answered._tag === "Success") {
              acknowledged++;
              yield* note(`${target.agent}: interrupt acknowledged — ${about}`);
            } else {
              yield* note(
                `${target.agent}: interrupt refused (${reason(answered.failure)}) — ${about}`,
              );
            }
          });
        for (const one of running) {
          if (!(yield* stillRunning(server))) {
            break;
          }
          yield* interrupt(one);
        }
        yield* once(server);
        const busy = Arr.filter(threads, (thread) => thread.running.length > 0);
        for (;;) {
          if (!(yield* stillRunning(server))) {
            return yield* survivors(
              target.pid,
              noted,
              running,
              deadline,
              short(),
              signalled,
              once,
              inspected,
            );
          }
          // WARNING: read back rather than assumed: a lost connection is not a turn that ended.
          let unread: string | null = null;
          const unended: typeof running = [];
          for (const thread of busy) {
            const now = yield* runningTurns(client, thread.id).pipe(Effect.result);
            if (now._tag === "Failure") {
              unread = reason(now.failure);
              unended.push(...Arr.filter(running, (one) => one.thread === thread.id));
              continue;
            }
            for (const turn of now.success) {
              let one = Option.getOrUndefined(
                Arr.findFirst(
                  running,
                  (asked) => asked.thread === thread.id && asked.turn === turn,
                ),
              );
              if (one === undefined) {
                one = { thread: thread.id, turn, transcript: thread.transcript };
                running.push(one);
                yield* interrupt(one);
              }
              unended.push(one);
            }
          }
          if ((yield* Clock.currentTimeMillis) >= deadline) {
            const seconds = Math.round(budgetMs / 1000);
            return notQuiet(
              unread !== null
                ? `its turns could not be read back (${unread}), and its server is still up after ${seconds}s`
                : unended.length > 0
                  ? `${Arr.join(
                      Arr.map(unended, (one) => `turn ${one.turn}`),
                      ", ",
                    )} still running after ${seconds}s`
                  : `its server is still up after ${seconds}s`,
            );
          }
          yield* harnessAgainAfter(50);
        }
      }),
    ).pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          if (yield* stillRunning(server)) {
            return notQuiet(reason(cause));
          }
          return yield* survivors(
            target.pid,
            noted,
            turns,
            deadline,
            short(),
            signalled,
            once,
            inspected,
          );
        }),
      ),
    );
  });

const SURVIVOR_GRACE_MS = 2000;

// WARNING: an unnoted process is named and left alone; only the noted processes get the SIGTERM.
const survivors = (
  root: number,
  noted: ReadonlyArray<SeenProcess>,
  turns: Stopped["turns"],
  deadline: number,
  short: Stopped["state"],
  signalled: ReadonlyArray<SeenProcess>,
  once: (one: SeenProcess) => Effect.Effect<void>,
  inspected: boolean,
) =>
  Effect.gen(function* () {
    const proven = (one: SeenProcess) =>
      Arr.some(noted, (seen) => seen.pid === one.pid && seen.started === one.started);
    const sessions = yield* readsSessions;
    if (!sessions && !inspected) {
      return {
        state: "failed",
        turns,
        reason:
          "its server exited before its session could be inspected; this platform cannot establish whether its child processes have stopped",
        signalled,
        left: noted,
        noted,
      } satisfies Stopped;
    }
    const absent = yield* untilProcesses(processAbsent(root), Boolean, 50, deadline);
    if (!absent) {
      return yield* new Cause.UnknownError(root, `server process ${root} is not proven absent`);
    }
    const remaining = Effect.gen(function* () {
      return sessions
        ? yield* sessionOf(root)
        : yield* Effect.filter(noted, (one) =>
            Effect.gen(function* () {
              const now = yield* processOf(one.pid);
              if (now !== null) {
                return now.started === one.started;
              }
              if (yield* processAbsent(one.pid)) {
                return false;
              }
              return yield* new Cause.UnknownError(
                one.pid,
                `process ${one.pid} could not be inspected`,
              );
            }),
          );
    });
    for (const one of yield* remaining) {
      if (proven(one)) {
        yield* once(one);
      }
    }
    const until = Math.max(deadline, (yield* Clock.currentTimeMillis) + SURVIVOR_GRACE_MS);
    const left = yield* untilProcesses(remaining, (left) => left.length === 0, 50, until);
    if (left.length === 0) {
      return {
        state: "quiet",
        turns,
        reason: null,
        signalled,
        left: [],
        noted,
      } satisfies Stopped;
    }
    const named = Arr.map(
      left,
      (one) =>
        `pid ${one.pid}${proven(one) || Arr.some(signalled, (seen) => seen.pid === one.pid && seen.started === one.started) ? "" : " (not signalled: not proven its)"}`,
    );
    return {
      state: short,
      turns,
      reason: `its server exited, but ${Arr.join(named, ", ")} of its session is still running`,
      signalled,
      left: Arr.map(left, (one) => ({ pid: one.pid, started: one.started })),
      noted,
    } satisfies Stopped;
  }).pipe(
    Effect.catch((cause) =>
      Effect.succeed<Stopped>({
        state: "failed",
        turns,
        reason: `its server or child processes could not be proven stopped (${reason(cause)})`,
        signalled,
        left: noted,
        noted,
      }),
    ),
  );

export const codexPort: (server: string) => CompactionPort = (server) => ({
  gate: gateVersion("codex"),
  ready: (ctx) =>
    ctx.endpoint === null
      ? Effect.succeed(false)
      : codexReachable(ctx.endpoint).pipe(Effect.as(true)),
  install: (ctx) =>
    codexEndpoint(ctx, server).pipe(
      Effect.map(({ endpoint, pid, command }) => ({
        args: ["--remote", endpoint],
        endpoint,
        pid,
        command,
      })),
    ),
  stop: stopCodex,
  questions: (ctx) =>
    Effect.gen(function* () {
      const url = yield* codexAt(ctx);
      return yield* withCodex(url, (client) =>
        withBoundThread(client, ctx.cwd, (threadId) =>
          Effect.map(askedQuestions(client, threadId), (asked) =>
            Arr.map(asked, (one) => ({
              id: one.id,
              questions: Arr.map(one.questions, (q) => ({
                question: q.title,
                options: Arr.map(q.options ?? [], (label) => ({ label })),
              })),
            })),
          ),
        ).pipe(Effect.map((found) => found ?? [])),
      );
    }),
  usage: (ctx) =>
    Effect.gen(function* () {
      const url = yield* codexAt(ctx);
      return yield* withCodex(url, (client) =>
        withBoundThread(client, ctx.cwd, (threadId) =>
          Effect.gen(function* () {
            yield* writeEvent(ctx.dir, { session: threadId, kind: "session" });
            return yield* codexContext(client, threadId);
          }),
        ),
      );
    }),
  records: (ctx) =>
    Effect.gen(function* () {
      const url = yield* codexAt(ctx);
      const threads = yield* withCodex(url, (client) => agentThreads(client, ctx.cwd));
      return Arr.getSomes(
        Arr.map(threads, (thread) =>
          thread.transcript === null || thread.ephemeral
            ? Option.none()
            : Option.some<Source>({
                path: thread.transcript,
                format: "codex",
                parent: thread.parent,
              }),
        ),
      );
    }),
  request: (ctx, requestId) =>
    Effect.gen(function* () {
      // WARNING: only startCompaction's failure may have reached the server; the steps before it are requests that never left.
      const url = yield* codexAt(ctx);
      yield* withCodex(url, (client) =>
        Effect.gen(function* () {
          const submitted = yield* withBoundThread(client, ctx.cwd, (threadId) =>
            Effect.gen(function* () {
              // WARNING: thread/compact/start carries no request id, so a compaction that was not there before is the only candidate for this request.
              const before = yield* compactionItems(client, threadId);
              yield* writeEvent(ctx.dir, {
                session: threadId,
                kind: "start",
                request: requestId,
                items: Arr.map(before, (item) => item.id),
              });
              yield* submitting(startCompaction(client, threadId));
              return true;
            }),
          );
          if (submitted === null) {
            return yield* new Unsubmitted({
              message: `${ctx.agent} has no Codex thread to compact`,
            });
          }
        }),
      );
      return null;
    }).pipe(beforeSubmitting),
  poll: (ctx, requestId) =>
    Effect.gen(function* () {
      const url = yield* codexAt(ctx);
      const events = yield* readEvents(ctx.dir);
      const started = Option.getOrUndefined(
        Arr.findFirst(events, (event) => event.kind === "start" && event.request === requestId),
      );
      if (!started?.session) {
        return null;
      }
      const threadId = started.session;
      const before = new Set(started.items ?? []);
      return yield* withCodex(url, (client) =>
        Effect.gen(function* () {
          const now = yield* compactionItems(client, threadId);
          const mine = Option.getOrUndefined(Arr.findFirst(now, (item) => !before.has(item.id)));
          if (!mine) {
            return null;
          }
          const outcome = yield* turnOutcome(client, threadId, mine.turnId);
          if (outcome.kind === "running") {
            return null;
          }
          return outcome.kind === "completed"
            ? ({ kind: "success" } as const)
            : ({ kind: "failure", reason: outcome.reason } as const);
        }),
      );
    }),
  reconcile: (ctx, _since, requestId) =>
    Effect.gen(function* () {
      const url = yield* codexAt(ctx);
      const events = yield* readEvents(ctx.dir);
      const started =
        requestId === undefined
          ? undefined
          : Option.getOrUndefined(
              Arr.findFirst(
                events,
                (event) => event.kind === "start" && event.request === requestId,
              ),
            );
      return yield* withCodex(url, (client) =>
        Effect.gen(function* () {
          const threadId =
            started?.session ??
            (yield* withBoundThread(client, ctx.cwd, (id) => Effect.succeed(id)));
          if (!threadId) {
            return {
              kind: "failure",
              reason: `${ctx.agent} has no Codex thread to confirm compaction on`,
            } as const;
          }
          const active = yield* runningTurns(client, threadId);
          if (active.length > 0) {
            return null;
          }
          if (started?.session) {
            const before = new Set(started.items ?? []);
            const now = yield* compactionItems(client, threadId);
            const mine = Option.getOrUndefined(Arr.findFirst(now, (item) => !before.has(item.id)));
            if (mine) {
              const outcome = yield* turnOutcome(client, threadId, mine.turnId);
              if (outcome.kind === "running") {
                return null;
              }
              return outcome.kind === "completed"
                ? ({ kind: "success" } as const)
                : ({ kind: "failure", reason: outcome.reason } as const);
            }
          }
          return {
            kind: "failure",
            reason:
              started?.session === undefined
                ? "compaction start was never recorded and Codex is idle"
                : "Codex is idle with no compaction item recorded for this request",
          } as const;
        }),
      );
    }),
});

// WARNING: each OpenCode v2 agent owns its own `opencode serve` process on a loopback port 0 with its own password and OPENCODE_CONFIG_CONTENT.
const OPENCODE_SERVER = "opencode serve";
// WARNING: mise/npm wrappers exec `.../opencode.exe serve ...`, so match the flags rather than `opencode serve`.
const OPENCODE_SERVER_MATCH = "serve --hostname 127.0.0.1";
const OPENCODE_LOG = "server.log";
const OPENCODE_PASSWORD = "server.password";
export const OPENCODE_USAGE = "opencode-usage.jsonl";
const OPENCODE_LISTENING = /http:\/\/127\.0\.0\.1:(\d+)/;
const OPENCODE_START_MS = 30_000;

export const opencodePassword = Effect.fn("Compactors.opencodePassword")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(dir, OPENCODE_PASSWORD)).pipe(
    Effect.map((text) => Str.trim(text) || null),
    Effect.orElseSucceed(() => null),
  );
});

const opencodeAt = (ctx: AgentContext) =>
  ctx.endpoint === null
    ? Effect.fail(
        new Cause.NoSuchElementError(`${ctx.agent} has no OpenCode server endpoint recorded`),
      )
    : Effect.succeed(ctx.endpoint);

// WARNING: read from the agent's own telemetry, since the server cannot say which of a project's sessions is this agent's.
const opencodeBound = Effect.fn("Compactors.opencodeBound")(function* (
  ctx: LaunchContext,
  base: string,
  password: string | null,
) {
  const bound = Arr.filter(yield* readEvents(ctx.dir), (event) => event.kind === "session").at(
    -1,
  )?.session;
  if (!bound) {
    return yield* new Cause.NoSuchElementError(`${ctx.agent} has no OpenCode session recorded`);
  }
  yield* sessionIsHere(base, bound, ctx.cwd, password);
  return bound;
});

const opencodeLaunch = Effect.fn("Compactors.opencodeLaunch")(function* (ctx: LaunchContext) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const password = yield* (yield* SecureRandom.SecureRandom).uuidV4();
  const passwordFile = path.join(ctx.dir, OPENCODE_PASSWORD);
  yield* fs.writeFileString(passwordFile, password, { mode: 0o600 });
  const quotedPassword = yield* Effect.orDie(Effect.fromResult(CommandLine.quote(password)));
  const served = yield* servedEndpoint({
    cwd: ctx.cwd,
    log: path.join(ctx.dir, OPENCODE_LOG),
    command: `${OPENCODE_SERVER} --hostname 127.0.0.1 --port 0`,
    listening: OPENCODE_LISTENING,
    startMs: OPENCODE_START_MS,
    what: OPENCODE_SERVER,
    env: [...(ctx.env ?? []), `export OPENCODE_SERVER_PASSWORD=${quotedPassword}`],
  });
  return yield* Effect.gen(function* () {
    const base = `http://127.0.0.1:${served.found}`;
    const session = ctx.session ?? (yield* createSession(base, password));

    // WARNING: recorded before the agent starts, so the first boundary reads the session Collie made.
    yield* writeEvent(ctx.dir, { session, kind: "session" });
    return {
      args: ["--server", base, "--session", session],
      endpoint: base,
      pid: served.pid,
      command: OPENCODE_SERVER_MATCH,
      session,
    };
  }).pipe(Effect.onError(() => terminate(served.pid)));
});

// WARNING: one SIGTERM only, never SIGKILL; a running session is interrupted first, then its server and session processes are proven quiet.
const stopOpencode = (
  target: StopTarget,
  note: (line: string) => Effect.Effect<void>,
  budgetMs: number,
) =>
  Effect.gen(function* () {
    invalidateBoundThread(target.endpoint);
    const deadline = (yield* Clock.currentTimeMillis) + budgetMs;
    const signalled = [...target.signalled];
    const before = (one: SeenProcess) =>
      Arr.some(signalled, (seen) => seen.pid === one.pid && seen.started === one.started);
    const once = (one: SeenProcess) =>
      before(one)
        ? Effect.void
        : terminate(one.pid).pipe(
            Effect.tap(() =>
              Effect.sync(() => signalled.push({ pid: one.pid, started: one.started })),
            ),
          );
    const refused = (why: string) =>
      ({
        state: "failed",
        turns: null,
        reason: why,
        signalled,
        left: target.noted,
        noted: target.noted,
      }) satisfies Stopped;
    const server = yield* processOf(target.pid);
    if (server === null) {
      if (!(yield* processAbsent(target.pid))) {
        return refused(`pid ${target.pid} could not be inspected`);
      }
      return yield* survivors(
        target.pid,
        target.noted,
        null,
        deadline,
        "failed",
        signalled,
        once,
        false,
      );
    }
    if (!pipe(server.command, Str.includes(target.command))) {
      return refused(`pid ${target.pid} is \`${server.command}\`, not \`${target.command}\``);
    }
    if (target.started !== null && server.started !== target.started) {
      return refused(`pid ${target.pid} started at ${server.started}, not ${target.started}`);
    }

    const seen = (one: ProcessInfo) =>
      ({ pid: one.pid, started: one.started }) satisfies SeenProcess;
    const sessionRead = yield* sessionOf(target.pid).pipe(Effect.result);
    if (sessionRead._tag === "Failure") {
      if (yield* stillRunning(server)) {
        return {
          state: "failed",
          turns: null,
          reason: `pid ${target.pid} session could not be inspected (${reason(sessionRead.failure)})`,
          signalled,
          left: [seen(server), ...target.noted],
          noted: target.noted,
        } satisfies Stopped;
      }
      return yield* survivors(
        target.pid,
        target.noted,
        null,
        deadline,
        "failed",
        signalled,
        once,
        false,
      );
    }
    const sessionProcs = sessionRead.success;
    const inspected = yield* stillRunning(server);
    const noted = [...target.noted];
    for (const one of sessionProcs) {
      if (!Arr.some(noted, (s) => s.pid === one.pid && s.started === one.started)) {
        noted.push(seen(one));
      }
    }

    if (target.dir !== undefined) {
      const bound = Arr.filter(
        yield* readEvents(target.dir).pipe(Effect.orElseSucceed(() => [])),
        (event) => event.kind === "session",
      ).at(-1)?.session;
      if (bound) {
        const password = yield* opencodePassword(target.dir);
        yield* interruptSession(target.endpoint, bound, password).pipe(
          Effect.tap(() =>
            note(`${target.agent}: interrupted OpenCode session ${bound} on ${target.endpoint}`),
          ),
          Effect.ignore,
        );
      }
    }

    yield* once(server);
    const alive = yield* untilProcesses(stillRunning(server), (alive) => !alive, 50, deadline);
    if (alive) {
      const seconds = Math.round(budgetMs / 1000);
      return {
        state: "submitted",
        turns: [],
        reason: `its server is still up after ${seconds}s`,
        signalled,
        left: Arr.map([server, ...sessionProcs], seen),
        noted,
      } satisfies Stopped;
    }
    return yield* survivors(
      target.pid,
      noted,
      [],
      deadline,
      "submitted",
      signalled,
      once,
      inspected,
    );
  });

const opencode: CompactionPort = {
  gate: gateVersion("opencode"),
  install: opencodeLaunch,
  stop: stopOpencode,
  ready: (ctx) =>
    ctx.endpoint === null
      ? Effect.succeed(false)
      : opencodePassword(ctx.dir).pipe(
          Effect.flatMap((password) => opencodeBound(ctx, ctx.endpoint!, password)),
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
  records: (ctx) =>
    Path.Path.use((path) =>
      Effect.succeed([
        { path: path.join(ctx.dir, OPENCODE_USAGE), format: "opencode" as const, parent: null },
      ]),
    ),
  usage: (ctx) =>
    Effect.gen(function* () {
      const base = yield* opencodeAt(ctx);
      const password = yield* opencodePassword(ctx.dir);
      const session = yield* opencodeBound(ctx, base, password);
      return currentContext(yield* openCodeMessages(base, session, password));
    }),
  request: (ctx, requestId) =>
    Effect.gen(function* () {
      // WARNING: everything up to compact is preparation, so its failures are requests that never left; compact's own is not.
      const base = yield* opencodeAt(ctx);
      const password = yield* opencodePassword(ctx.dir);
      const session = yield* opencodeBound(ctx, base, password);
      const all = yield* openCodeMessages(base, session, password);
      yield* writeEvent(ctx.dir, {
        session,
        kind: "start",
        request: requestId,
        items: compactionIds(all),
      });
      // WARNING: a 200 only enqueues compaction; the outcome is read back off the session.
      yield* submitting(summarize(base, session, password));
      return null;
    }).pipe(beforeSubmitting),
  poll: (ctx, requestId) =>
    Effect.gen(function* () {
      const base = yield* opencodeAt(ctx);
      const password = yield* opencodePassword(ctx.dir);
      const started = Option.getOrUndefined(
        Arr.findFirst(
          yield* readEvents(ctx.dir),
          (event) => event.kind === "start" && event.request === requestId,
        ),
      );
      if (!started?.session) {
        return null;
      }
      const state = compactionAfter(
        yield* openCodeMessages(base, started.session, password),
        new Set(started.items ?? []),
      );
      if (state.kind === "none") {
        return null;
      }
      return state.kind === "done"
        ? ({ kind: "success" } as const)
        : ({ kind: "failure", reason: state.reason } as const);
    }),
  reconcile: (ctx, _since, requestId) =>
    Effect.gen(function* () {
      const base = yield* opencodeAt(ctx);
      const password = yield* opencodePassword(ctx.dir);
      const events = yield* readEvents(ctx.dir);
      const started =
        requestId === undefined
          ? undefined
          : Option.getOrUndefined(
              Arr.findFirst(
                events,
                (event) => event.kind === "start" && event.request === requestId,
              ),
            );
      const session = started?.session ?? (yield* opencodeBound(ctx, base, password));
      const all = yield* openCodeMessages(base, session, password);
      if (started?.session) {
        const state = compactionAfter(all, new Set(started.items ?? []));
        if (state.kind === "done") {
          return { kind: "success" } as const;
        }
        if (state.kind === "failed") {
          return { kind: "failure", reason: state.reason } as const;
        }
      }
      const running = Arr.some(
        all,
        (message) => message.type === "compaction" && message.status === "running",
      );
      if (running) {
        return null;
      }
      return {
        kind: "failure",
        reason:
          started?.session === undefined
            ? "compaction start was never recorded and no compaction is running"
            : "OpenCode has no running or completed compaction for this request",
      } as const;
    }),
};

const agyTranscriptFor = Effect.fn("Compactors.agyTranscriptFor")(function* (dir: string) {
  const events = yield* readEvents(dir).pipe(Effect.orElseSucceed(() => []));
  const direct = Option.getOrUndefined(
    Arr.findLast(events, (event) => event.transcript !== undefined),
  )?.transcript;
  if (direct !== undefined) {
    return direct;
  }
  const session = Option.getOrUndefined(
    Arr.findLast(events, (event) => event.kind === "session" && event.session !== null),
  )?.session;
  if (session === undefined || session === null) {
    return null;
  }
  const home = yield* Config.String("HOME").pipe(
    Config.withDefault(""),
    Effect.orElseSucceed(() => ""),
  );
  return home === "" ? null : agyTranscriptPath(home, session);
});

const agyReadTranscript = Effect.fn("Compactors.agyReadTranscript")(function* (dir: string) {
  const transcript = yield* agyTranscriptFor(dir);
  if (transcript === null) {
    return null;
  }
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(transcript).pipe(Effect.orElseSucceed(() => null));
});

const antigravity: CompactionPort = {
  gate: gateVersion("antigravity"),
  install: (ctx) =>
    Effect.gen(function* () {
      if (ctx.session !== undefined) {
        yield* writeEvent(ctx.dir, { session: ctx.session, kind: "session" });
      }
      return { args: [] };
    }),
  usage: (ctx) =>
    Effect.gen(function* () {
      const text = yield* agyReadTranscript(ctx.dir);
      const fromTranscript = text === null ? null : agyContextTokens(text);
      return fromTranscript ?? (yield* latestUsage(ctx.dir));
    }),
  records: (ctx) =>
    Effect.gen(function* () {
      const known = yield* transcriptsIn(ctx.dir);
      if (known.length > 0) {
        return Arr.map(known, (path) => ({ path, format: "antigravity" as const, parent: null }));
      }
      const fallback = yield* agyTranscriptFor(ctx.dir);
      if (fallback === null) {
        return [];
      }
      const fs = yield* FileSystem.FileSystem;
      return (yield* fs.exists(fallback).pipe(Effect.orElseSucceed(() => false)))
        ? [{ path: fallback, format: "antigravity" as const, parent: null }]
        : [];
    }),
  ready: (ctx) =>
    Effect.gen(function* () {
      if (ctx.readPane !== undefined) {
        const screen = yield* ctx.readPane();
        if (screen !== null && agyPromptReady(screen)) {
          return true;
        }
        // WARNING: install writes a synthetic session event without a transcript before --resume starts; ignore it until the TUI prompt or a real hook event arrives.
        const events = yield* readEvents(ctx.dir).pipe(Effect.orElseSucceed(() => []));
        return Arr.some(
          events,
          (event) => event.kind !== "session" || event.transcript !== undefined,
        );
      }
      return yield* reported(ctx);
    }),
  request: (ctx, requestId) =>
    Effect.gen(function* () {
      const events = yield* readEvents(ctx.dir).pipe(Effect.orElseSucceed(() => []));
      const session =
        Option.getOrUndefined(Arr.findLast(events, (event) => event.kind === "session"))?.session ??
        null;
      const text = yield* agyReadTranscript(ctx.dir);
      const before = text === null ? [] : agyCheckpoints(text);
      yield* writeEvent(ctx.dir, {
        session,
        kind: "start",
        request: requestId,
        items: Arr.map(before, (one) => String(one.step)),
      });
      return yield* submitCompaction(ctx, requestId, "/compact");
    }),
  poll: (ctx, requestId) =>
    Effect.gen(function* () {
      const events = yield* readEvents(ctx.dir);
      const started = Option.getOrUndefined(
        Arr.findFirst(events, (event) => event.kind === "start" && event.request === requestId),
      );
      if (started === undefined) {
        return null;
      }
      const text = yield* agyReadTranscript(ctx.dir);
      if (text === null) {
        return null;
      }
      const before = new Set(started.items ?? []);
      const found = Arr.some(
        agyCheckpoints(text),
        (one) => !before.has(String(one.step)) || epochMs(one.at) >= started.at,
      );
      return found ? ({ kind: "success" } as const) : null;
    }),
  reconcile: (ctx, since) =>
    Effect.gen(function* () {
      const text = yield* agyReadTranscript(ctx.dir);
      if (text === null) {
        return { kind: "failure", reason: "it never said where its transcript is" } as const;
      }
      return Arr.some(agyCheckpoints(text), (one) => epochMs(one.at) >= since)
        ? ({ kind: "success" } as const)
        : ({
            kind: "failure",
            reason: "its transcript shows no compaction since it was asked for",
          } as const);
    }),
};

export const COMPACTION_PORTS: CompactionPorts = {
  claude,
  codex: codexPort(CODEX_SERVER),
  opencode,
  pi,
  antigravity,
};

// WARNING: counted, not timestamped, so a submission already turned into an override is not counted again.
export const externalSubmissions = (dir: string) =>
  Effect.map(externalSubmits(dir), (ats) => ats.length);

export const externalSubmits = Effect.fnUntraced(function* (dir: string) {
  return Arr.map(
    Arr.filter(
      yield* readEvents(dir),
      (event) => event.kind === "submit" && event.reason === "external",
    ),
    (event) => event.at,
  );
});

// WARNING: Claude's UserPromptSubmit hook is the only witness; 0 is "no person typed into it that Collie can see".
export const lastTyped = Effect.fn("Compactors.lastTyped")(function* (
  stateDir: string,
  agent: string,
) {
  const path = yield* Path.Path;
  return Arr.reduce(yield* externalSubmits(path.join(stateDir, CONTROL_DIR, agent)), 0, Math.max);
});

export const submittedDelivery = Effect.fnUntraced(function* (dir: string, delivery: string) {
  return Arr.some(
    yield* readEvents(dir),
    (event) => event.kind === "submit" && event.delivery === delivery,
  );
});
