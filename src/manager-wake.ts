import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  Clock,
  Config,
  Duration,
  Effect,
  FileSystem,
  Option,
  Order,
  Path,
  Queue,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { MANAGER_ROTATIONS, ManagerWake, NEWS_BATCH } from "./board-model";
import type { ManagerRotation, ManagerWokenBy, Significance } from "./board-model";
import { CacheTtlResolver, resolveEffectiveCacheTtl, resolveRoleCacheTtlInput } from "./cache-ttl";
import { OPENCODE_USAGE } from "./compactors";
import { loadDefaults } from "./config";
import { promptManager } from "./dispatcher";
import type { PluginEnv } from "./env";
import { Herdr } from "./herdr";
import type { AgentStatus, ManagerTerminal } from "./herdr";
import { HARNESSES, personaPrefix } from "./harness";
import { DEFAULT_MODEL, pinned, resolveWithRoom, said as saidChoice } from "./harness-choice";
import type { AgentChoice, Chosen, Room } from "./harness-choice";
import { appendJournal, readJournal } from "./journal";
import { endManager, managerAgent, managerTerminal, openManager } from "./manager";
import { managerInbox } from "./manager-forward";
import { append as appendNews, asText, newsPath, read as readNews, settle } from "./news";
import { pending, uncertain } from "./news";
import type { Item } from "./news";
import { grantOf, isArchived, readProject } from "./project";
import type { ProjectRecord, WakePolicy } from "./project";
import { COMPACT_AT_TOKENS } from "./settings";
import { machineHerd } from "./steering";
import { epochMs, nowIso } from "./time";
import { projectHandover } from "./tools";
import { Usage } from "./usage";
import { contextOf, observedCacheTtlOf, readSource } from "./usage-ledger-model";
import type { Format, Request, Source } from "./usage-ledger-model";
import { roomFor, usedFor } from "./usage-model";

const URGENT: ReadonlySet<Significance> = new Set(["decision", "consequential"]);

const minuteOf = (clock: string) => {
  const [hours, minutes] = Arr.map(Str.split(clock, ":"), Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
};

const isQuiet = (policy: WakePolicy, minute: number) => {
  if (policy.quiet === undefined) {
    return false;
  }
  const from = minuteOf(policy.quiet.from);
  const to = minuteOf(policy.quiet.to);
  return from <= to ? minute >= from && minute < to : minute >= from || minute < to;
};

const CLOCK = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export const localMinute = (ms: number) => minuteOf(CLOCK.format(ms));

export const judge = (o: {
  readonly policy: WakePolicy;
  readonly items: ReadonlyArray<Significance>;
  readonly status: AgentStatus | undefined;
  readonly lastTurnEnded: number | undefined;
  readonly now: number;
  readonly minute: number;
  readonly warmMs: number;
}) => {
  const decided: "wake" | "hold" =
    o.policy.paused === true ||
    o.items.length === 0 ||
    o.status === "working" ||
    o.status === "blocked"
      ? "hold"
      : Arr.some(o.items, (one) => URGENT.has(one))
        ? "wake"
        : o.policy.routine !== "next" &&
            !isQuiet(o.policy, o.minute) &&
            o.status !== undefined &&
            o.lastTurnEnded !== undefined &&
            o.now - o.lastTurnEnded < o.warmMs
          ? "wake"
          : "hold";
  return decided;
};

const Line = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("wake"), ...ManagerWake.fields }),
  Schema.Struct({ kind: Schema.Literal("ended"), at: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("rotated"),
    at: Schema.String,
    cause: Schema.Literals(MANAGER_ROTATIONS),
    harness: Schema.String,
    model: Schema.String,
    effort: Schema.String,
    from: Schema.optionalKey(Schema.String),
    why: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("usage"),
    at: Schema.String,
    tokens: Schema.Finite,
    context: Schema.NullOr(Schema.Finite),
    cacheTtlMs: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  }),
]);
const LineJson = Schema.fromJsonString(Line);

const journalOf = Effect.fn("ManagerWake.journalOf")(function* (stateDir: string, project: string) {
  const path = yield* Path.Path;
  return path.join(stateDir, "projects", project, "manager", "journal.jsonl");
});

export const managerJournal = Effect.fn("ManagerWake.journal")(function* (
  stateDir: string,
  project: string,
) {
  return yield* readJournal(yield* journalOf(stateDir, project), LineJson).pipe(
    Effect.orElseSucceed(() => []),
  );
});

export interface ManagerMemo {
  readonly woke?: { readonly at: string; readonly by: ManagerWokenBy };
  readonly lastTurnEnded?: string;
  readonly held: number;
  readonly working: boolean;
  readonly rotated?: { readonly at: string; readonly cause: ManagerRotation };
  readonly fallback?: { readonly from: string; readonly why: string } | undefined;
  readonly pending?: ManagerRotation | undefined;
  readonly outOfUsage?: { readonly until?: string } | undefined;
  readonly observedCacheTtlMs?: number | undefined;
}

// WARNING: the board reads this, never the journal, so a board build does no file reads for its Managers.
const memos = new Map<string, ManagerMemo>();

export const managerMemo = (project: string) => memos.get(project);

const listeners = new Set<() => void>();

export const managersMoved = Stream.callback<void>((queue) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const told = () => {
        Queue.offerUnsafe(queue, undefined);
      };
      listeners.add(told);
      return told;
    }),
    (told) => Effect.sync(() => listeners.delete(told)),
  ),
);

const remember = (project: string, change: Partial<ManagerMemo>) =>
  Effect.sync(() => {
    memos.set(project, { held: 0, working: false, ...memos.get(project), ...change });
    for (const told of listeners) {
      told();
    }
  });

const recall = Effect.fn("ManagerWake.recall")(function* (stateDir: string, project: string) {
  if (memos.has(project)) {
    return;
  }
  const lines = yield* managerJournal(stateDir, project);
  const woke = Arr.findLast(lines, (line) => line.kind === "wake");
  const ended = Arr.findLast(lines, (line) => line.kind === "ended");
  const rotated = Option.getOrUndefined(Arr.findLast(lines, (line) => line.kind === "rotated"));
  const used = Option.getOrUndefined(
    Arr.findLast(
      lines,
      (line) => line.kind === "usage" && line.cacheTtlMs !== undefined && line.cacheTtlMs !== null,
    ),
  );
  // WARNING: a remember made during the read is newer than the journal, so it must not be overwritten.
  if (memos.has(project)) {
    return;
  }
  memos.set(project, {
    held: 0,
    working: false,
    ...(woke._tag === "Some" && { woke: { at: woke.value.at, by: woke.value.by } }),
    ...(ended._tag === "Some" && { lastTurnEnded: ended.value.at }),
    ...(rotated !== undefined && { rotated: { at: rotated.at, cause: rotated.cause } }),
    ...(rotated?.from !== undefined && {
      fallback: { from: rotated.from, why: rotated.why ?? "" },
    }),
    ...(used !== undefined &&
      used.kind === "usage" &&
      used.cacheTtlMs !== undefined &&
      used.cacheTtlMs !== null && { observedCacheTtlMs: used.cacheTtlMs }),
  });
});

const conversationOf = (project: string) => `manager:${project}`;

// WARNING: filled from every side-jobs round's Runs, so finding whose News it is reads nothing.
const projectOfRun = new Map<string, string | null>();

const ownerOf = (run: string) => projectOfRun.get(run) ?? null;

export const heldFor = Effect.fn("ManagerWake.held")(function* (env: PluginEnv, project: string) {
  const herd = yield* machineHerd(env).pipe(Effect.orElseSucceed(() => null));
  const own = herd === null ? null : yield* newsPath(env.stateDir, herd);
  const inbox = yield* managerInbox(env.stateDir, project);
  const conversation = conversationOf(project);
  const items: Array<Item> = [];
  const files = new Map<string, string>();
  for (const file of own === null ? [inbox] : [own, inbox]) {
    const lines = yield* readNews(file);
    const doubted = new Set(uncertain(lines, conversation));
    for (const item of pending(lines, conversation, Number.POSITIVE_INFINITY).items) {
      if (doubted.has(item.key) || (file === own && ownerOf(item.run) !== project)) {
        continue;
      }
      items.push(item);
      files.set(item.key, file);
    }
  }
  const oldestFirst = Arr.sort(
    items,
    Order.mapInput(Order.String, (item: Item) => item.at),
  );
  return { files, items: oldestFirst };
});

const explicitWarmOverride = Config.option(Config.Duration("COLLIE_MANAGER_WARM")).pipe(
  Effect.orElseSucceed(Option.none),
);

export const managerWarmWindowMs = Effect.fn("ManagerWake.warmWindowMs")(function* (
  env: PluginEnv,
  project: string,
  live: ManagerTerminal | undefined,
) {
  const override = yield* explicitWarmOverride;
  if (Option.isSome(override)) {
    return Duration.toMillis(override.value);
  }
  const harness = live?.harness ?? "claude";
  const resolver = yield* Effect.serviceOption(CacheTtlResolver);
  if (Option.isSome(resolver)) {
    const resolved = yield* resolver.value.resolve({ id: project, harness, role: "pm" });
    return Duration.toMillis(resolved.warmWindow);
  }
  const observedMs = memos.get(project)?.observedCacheTtlMs;
  const input = yield* resolveRoleCacheTtlInput({
    env,
    harness,
    role: "pm",
    observedTtl: observedMs !== undefined ? Duration.millis(observedMs) : null,
  });
  return Duration.toMillis(resolveEffectiveCacheTtl(input).warmWindow);
});

export const CHECK_IN_WORKFLOW = "manager-check-in";

export const checkInName = (project: string) => `check-in-${project}`;

const CHECK_IN_CRONS = { "30m": "*/30 * * * *", "2h": "0 */2 * * *" } as const;

const checkInCron = Config.option(Config.String("COLLIE_MANAGER_CHECK_IN_CRON")).pipe(Effect.orDie);

export const checkInStart = (env: PluginEnv, project: string, every: keyof typeof CHECK_IN_CRONS) =>
  Effect.map(checkInCron, (cron) => ({
    change: "add" as const,
    name: checkInName(project),
    cron: Option.getOrElse(cron, () => CHECK_IN_CRONS[every]),
    paused: false,
    start: {
      workflow: CHECK_IN_WORKFLOW,
      inputs: { project },
      workspace: `${env.stateDir}/projects/${project}`,
      verify: [],
    },
  }));

const CHECK_IN_NOTHING = "Nothing new is held for you: look at your live Tasks.";

const locks = new Map<string, Semaphore.Semaphore>();
const lockOf = (project: string) => {
  let lock = locks.get(project);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    locks.set(project, lock);
  }
  return lock;
};

export type WakeOutcome = "woke" | "held" | "paused" | "quiet" | "gone";
export type DetailedWakeOutcome = WakeOutcome | "out_of_usage" | "not_running";

const launchModel = (choice: AgentChoice) =>
  choice.model === DEFAULT_MODEL
    ? (HARNESSES[choice.harness]?.defaultModel ?? DEFAULT_MODEL)
    : choice.model;

interface Choice {
  readonly picked: Chosen;
  readonly chain: ReadonlyArray<AgentChoice>;
  readonly room: Room;
  readonly effort: string;
  readonly firstOut: { readonly until?: string } | null;
}

const runsOn = (choice: Choice, one: AgentChoice, live: ManagerTerminal) =>
  one.harness === live.harness &&
  launchModel(one) === live.model &&
  (one.effort ?? choice.effort) === live.effort;

const sameChoice = (a: AgentChoice) => (b: AgentChoice) => saidChoice(a) === saidChoice(b);

const managerChoice = Effect.fn("ManagerWake.choice")(function* (
  env: PluginEnv,
  record: ProjectRecord,
) {
  const agent = yield* managerAgent(env, record);
  const usage = yield* Effect.serviceOption(Usage);
  const readings = Option.isSome(usage) ? yield* usage.value.readings : [];
  const now = yield* Clock.currentTimeMillis;
  const room = roomFor(readings, now);
  const bare = [{ harness: agent.harness, model: agent.model }];
  const layers = [{ ...bare[0], effort: agent.effort }];
  // WARNING: manager.effort is the Manager's default, so a harness that takes no effort is chosen without it.
  const resolve = (chain: ReadonlyArray<string>, judge: Room) => {
    const tried = resolveWithRoom(layers, chain, judge);
    return tried.ok ? tried : resolveWithRoom(bare, chain, judge);
  };
  const picked = resolve(agent.fallbacks, room);
  const first = resolve([], () => ({ room: true }));
  if (!picked.ok || !first.ok) {
    return null;
  }
  const primary = first.chosen.choice;
  const fallbacks = Arr.flatMap(agent.fallbacks, (entry) => {
    const one = resolve([entry], (choice) =>
      sameChoice(primary)(choice) ? { room: false, why: "first choice" } : { room: true },
    );
    return one.ok && one.chosen.from !== null ? [one.chosen.choice] : [];
  });
  const returned: Choice = {
    picked: picked.chosen,
    chain: [primary, ...fallbacks],
    room,
    effort: agent.effort,
    firstOut: room(pinned(primary), undefined).room
      ? null
      : Option.match(Option.fromNullishOr(usedFor(readings, primary, now)?.resetsAt), {
          onNone: () => ({}),
          onSome: (until) => ({ until }),
        }),
  };
  return returned;
});

const judgedCause = (choice: Choice, live: ManagerTerminal) => {
  if (runsOn(choice, choice.picked.choice, live)) {
    return undefined;
  }
  const running = Arr.findFirstIndex(choice.chain, (one) => runsOn(choice, one, live));
  const picked = Arr.findFirstIndex(choice.chain, sameChoice(choice.picked.choice));
  const cause: ManagerRotation =
    Option.isSome(running) && Option.isSome(picked) && picked.value < running.value
      ? "usage-returned"
      : choice.picked.from !== null
        ? "fallback"
        : "setting";
  return cause;
};

// WARNING: one wake at a time per Project, so two triggers cannot deliver the same held items twice.
export const wakeManagerDetailed = (
  env: PluginEnv,
  project: string,
  by: ManagerWokenBy,
  words?: string,
) =>
  lockOf(project)
    .withPermits(1)(
      Effect.gen(function* () {
        const record = yield* readProject(project);
        if (record === null || isArchived(record)) {
          const gone: DetailedWakeOutcome = "gone";
          return gone;
        }
        yield* recall(env.stateDir, project);
        const policy: WakePolicy = record.wake ?? {};
        const held = yield* heldFor(env, project);
        const herdr = new Herdr(env);
        const live = yield* herdr.manager(project).pipe(Effect.orElseSucceed(() => undefined));
        yield* remember(project, { held: held.items.length });
        const choice = yield* managerChoice(env, record).pipe(Effect.orElseSucceed(() => null));
        const outOfUsage =
          choice?.firstOut != null && grantOf(record, "past_usage") === "ask"
            ? choice.firstOut
            : undefined;
        yield* remember(project, { outOfUsage });
        if (policy.paused === true) {
          const paused: DetailedWakeOutcome = "paused";
          return paused;
        }
        if (outOfUsage !== undefined) {
          const waits: DetailedWakeOutcome = "out_of_usage";
          return waits;
        }
        if (by === "rotate" && live === undefined) {
          yield* remember(project, { pending: undefined });
          const stopped: DetailedWakeOutcome = "not_running";
          return stopped;
        }
        const judged =
          live === undefined || choice === null ? undefined : judgedCause(choice, live);
        const pending = memos.get(project)?.pending;
        const asked =
          pending === undefined || live === undefined
            ? undefined
            : pending === "setting" && choice !== null
              ? judged
              : pending;
        if (pending === "setting" && asked === undefined) {
          yield* remember(project, { pending: undefined });
        }
        const outcome: DetailedWakeOutcome =
          asked === undefined
            ? yield* decide(env, project, by, policy, held.items, live)
            : busy(live?.status)
              ? "held"
              : "woke";
        if (outcome !== "woke") {
          return outcome;
        }
        const cause = live === undefined ? "started" : (asked ?? judged);
        return yield* deliver(env, record, by, held, live, words, cause, choice);
      }),
    )
    .pipe(
      Effect.catchCause((cause) => {
        const failed: DetailedWakeOutcome = "held";
        return Effect.as(Effect.logWarning("a Manager's wake failed", cause), failed);
      }),
    );

export const wakeManager = (env: PluginEnv, project: string, by: ManagerWokenBy, words?: string) =>
  Effect.map(wakeManagerDetailed(env, project, by, words), (outcome) => {
    const mapped: WakeOutcome =
      outcome === "out_of_usage" || outcome === "not_running" ? "held" : outcome;
    return mapped;
  });

const decide = Effect.fn("ManagerWake.decide")(function* (
  env: PluginEnv,
  project: string,
  by: ManagerWokenBy,
  policy: WakePolicy,
  items: ReadonlyArray<Item>,
  live: ManagerTerminal | undefined,
) {
  const now = yield* Clock.currentTimeMillis;
  const said = (outcome: WakeOutcome) => outcome;
  if (policy.paused === true) {
    return said("paused");
  }
  if (by === "tell" || by === "resume") {
    return said("woke");
  }
  if (by === "check-in") {
    return isQuiet(policy, localMinute(now)) ? said("quiet") : said("woke");
  }
  const ended = memos.get(project)?.lastTurnEnded;
  const decided = judge({
    policy,
    items: Arr.map(items, (item) => item.significance),
    status: live?.status,
    lastTurnEnded: ended === undefined ? undefined : epochMs(ended),
    now,
    minute: localMinute(now),
    warmMs: yield* managerWarmWindowMs(env, project, live),
  });
  return said(decided === "wake" ? "woke" : "held");
});

const rotate = Effect.fn("ManagerWake.rotate")(function* (
  env: PluginEnv,
  record: ProjectRecord,
  live: ManagerTerminal | undefined,
  cause: ManagerRotation,
  choice: Choice | null,
) {
  if (live !== undefined) {
    yield* endManager(env, record.id);
  }
  const opened = yield* openManager(
    env,
    record,
    choice === null
      ? undefined
      : {
          harness: choice.picked.choice.harness,
          model: choice.picked.choice.model,
          effort: choice.picked.choice.effort ?? choice.effort,
        },
  );
  const at = yield* nowIso;
  const from = choice?.picked.from ?? null;
  const fallback =
    from === null ? undefined : { from: saidChoice(from), why: choice?.picked.why ?? "" };
  yield* appendJournal(yield* journalOf(env.stateDir, record.id), LineJson, {
    kind: "rotated",
    at,
    cause,
    harness: opened.harness,
    model: opened.model,
    effort: opened.effort,
    ...fallback,
  });
  yield* remember(record.id, { rotated: { at, cause }, fallback, pending: undefined });
  const handover = yield* projectHandover(env, record.id).pipe(
    Effect.catchCause(() => Effect.succeed("It could not be read now; ask collie_handover.")),
  );
  const moved = fallback === undefined ? "" : `: moved from ${fallback.from}, ${fallback.why}`;
  const intro = `You start a fresh session as ${record.name}'s Manager, rotated (${cause}${moved}). Your Project's handover:\n${handover}`;
  const adapter = HARNESSES[opened.harness];
  if (adapter === undefined || adapter.personaArgs !== undefined) {
    return intro;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const promptText = yield* fs
    .readFileString(path.join(env.stateDir, "projects", record.id, "manager", "system-prompt.md"))
    .pipe(Effect.orElseSucceed(() => ""));
  const prefix = personaPrefix(adapter, promptText);
  return prefix === null || Str.trim(prefix) === "" ? intro : `${prefix}\n\n${intro}`;
});

const deliver = Effect.fn("ManagerWake.deliver")(function* (
  env: PluginEnv,
  record: ProjectRecord,
  by: ManagerWokenBy,
  held: { readonly files: ReadonlyMap<string, string>; readonly items: ReadonlyArray<Item> },
  live: ManagerTerminal | undefined,
  words: string | undefined,
  rotation: ManagerRotation | undefined,
  choice: Choice | null,
) {
  const herdr = new Herdr(env);
  const seed = rotation === undefined ? [] : [yield* rotate(env, record, live, rotation, choice)];
  const kept = held.items.length > NEWS_BATCH ? held.items.slice(-NEWS_BATCH) : held.items;
  const batch = { items: kept, omitted: held.items.length - kept.length };
  const told = [...seed, ...(words === undefined || words === "" ? [] : [words])];
  const said =
    kept.length > 0
      ? [...told, `News from your Project:\n${asText(batch)}`]
      : told.length > 0
        ? told
        : [CHECK_IN_NOTHING];
  const at = yield* nowIso;
  const sent = yield* promptManager(
    herdr,
    managerTerminal(record.id),
    Arr.join(said, "\n\n"),
    `manager-${record.id}-${epochMs(at)}`,
  );
  const delivery = sent === "observed" ? "read" : "uncertain";
  for (const item of kept) {
    const file = held.files.get(item.key);
    if (file !== undefined) {
      yield* settle(file, item.key, delivery, conversationOf(record.id));
    }
  }
  const wake: typeof ManagerWake.Type = {
    at,
    by,
    items: kept,
    omitted: batch.omitted,
    delivery,
    ...(words !== undefined && words !== "" && { words }),
    ...(rotation !== undefined && { rotation }),
  };
  yield* appendJournal(yield* journalOf(env.stateDir, record.id), LineJson, {
    kind: "wake",
    ...wake,
  });
  yield* remember(record.id, { woke: { at, by }, held: held.items.length - kept.length });
  const woke: WakeOutcome = "woke";
  return woke;
});

// WARNING: a turn is told ended by core's status settling from working or blocked, never by a timer.
const busy = (status: AgentStatus | undefined) => status === "working" || status === "blocked";

export const managerTurns = (env: PluginEnv, herdr: Herdr) => {
  const was = new Map<string, AgentStatus>();
  return Stream.runForEach(herdr.managers(), (managers) =>
    Effect.forEach(
      managers,
      (one) =>
        Effect.gen(function* () {
          const before = was.get(one.project);
          was.set(one.project, one.status);
          yield* recall(env.stateDir, one.project);
          yield* remember(one.project, { working: one.status === "working" });
          if (!busy(before) || busy(one.status)) {
            return;
          }
          const at = yield* nowIso;
          const used = yield* sessionUsage(env, one).pipe(Effect.orElseSucceed(() => null));
          // WARNING: usage is written before ended, so a reader that counts the turn also sees its tokens.
          if (used !== null) {
            yield* appendJournal(yield* journalOf(env.stateDir, one.project), LineJson, {
              kind: "usage",
              at,
              ...used,
            });
          }
          yield* appendJournal(yield* journalOf(env.stateDir, one.project), LineJson, {
            kind: "ended",
            at,
          });
          yield* remember(one.project, {
            lastTurnEnded: at,
            ...(used !== null &&
              used.cacheTtlMs !== null && { observedCacheTtlMs: used.cacheTtlMs }),
          });
          const resolver = yield* Effect.serviceOption(CacheTtlResolver);
          if (Option.isSome(resolver)) {
            yield* resolver.value.invalidate({
              id: one.project,
              harness: one.harness || "claude",
              role: "pm",
            });
          }
          if (used !== null) {
            const { compactAtTokens } = yield* loadDefaults(env.userDir).pipe(
              Effect.orElseSucceed(() => ({ compactAtTokens: COMPACT_AT_TOKENS })),
            );
            if (compactAtTokens > 0 && used.context !== null && used.context > compactAtTokens) {
              yield* remember(one.project, { pending: memos.get(one.project)?.pending ?? "size" });
            }
          }
          yield* wakeManager(env, one.project, "turn");
        }),
      { discard: true },
    ),
  );
};

export const rotateManager = Effect.fn("ManagerWake.rotateManager")(function* (
  env: PluginEnv,
  project: string,
  cause: "asked" | "setting",
) {
  yield* recall(env.stateDir, project);
  const previous = memos.get(project)?.pending;
  yield* remember(project, { pending: cause });
  const outcome = yield* wakeManagerDetailed(env, project, "rotate");
  if (cause === "asked" && outcome === "out_of_usage") {
    yield* remember(project, { pending: previous });
  }
  return outcome;
});

const DAY = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" });
const dayOf = (ms: number) => DAY.format(ms);
const DAY_MS = 86_400_000;
const CODEX_DAYS = 31;

const CodexMeta = Schema.fromJsonString(
  Schema.Struct({ payload: Schema.Struct({ cwd: Schema.String }) }),
);
const codexCwd = Schema.decodeUnknownOption(CodexMeta);

const codexCwdOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const head = yield* fs
      .stream(file)
      .pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runHead,
        Effect.orElseSucceed(Option.none),
      );
    return Option.getOrUndefined(codexCwd(Option.getOrElse(head, () => "")))?.payload.cwd;
  });

const tokensOf = (one: Request) =>
  (one.input ?? 0) + (one.cacheRead ?? 0) + (one.cacheCreation ?? 0) + (one.output ?? 0);

// WARNING: the paths are each harness's own session-file layout for the Manager's folder; a moved layout reads as no usage.
const sessionFiles = Effect.fn("ManagerWake.sessionFiles")(function* (
  env: PluginEnv,
  running: ManagerTerminal,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = path.join(env.stateDir, "projects", running.project);
  const listed = (dir: string, format: Format) =>
    fs.readDirectory(dir).pipe(
      Effect.orElseSucceed(() => Arr.empty<string>()),
      Effect.map((names) =>
        Arr.map(Arr.filter(names, Str.endsWith(".jsonl")), (name) => {
          const source: Source = { path: path.join(dir, name), format, parent: null };
          return source;
        }),
      ),
    );
  switch (running.harness) {
    case "claude":
      return yield* listed(
        path.join(
          env.raw.CLAUDE_CONFIG_DIR ?? path.join(env.home, ".claude"),
          "projects",
          Str.replaceAll(/[^A-Za-z0-9]/g, "-")(cwd),
        ),
        "claude",
      );
    case "pi":
      return yield* listed(
        path.join(
          env.raw.PI_CODING_AGENT_DIR ?? path.join(env.home, ".pi", "agent"),
          "sessions",
          `--${Str.replaceAll(/[/\\:]/g, "-")(Str.replace(/^\//, "")(cwd))}--`,
        ),
        "pi",
      );
    case "opencode": {
      const own: ReadonlyArray<Source> = [
        { path: path.join(cwd, "manager", OPENCODE_USAGE), format: "opencode", parent: null },
      ];
      return own;
    }
    case "codex": {
      const now = yield* Clock.currentTimeMillis;
      const since = memos.get(running.project)?.rotated?.at;
      const from = Math.max(
        since === undefined ? now : epochMs(since) - DAY_MS,
        now - CODEX_DAYS * DAY_MS,
      );
      const days = Arr.dedupe(
        Arr.map(Arr.range(0, Math.ceil((now - from) / DAY_MS)), (back) =>
          Str.replaceAll("-", "/")(dayOf(now - back * DAY_MS)),
        ),
      );
      const root = path.join(env.raw.CODEX_HOME ?? path.join(env.home, ".codex"), "sessions");
      return Arr.flatten(
        yield* Effect.forEach(days, (day) => listed(path.join(root, day), "codex")),
      );
    }
    default: {
      const none: ReadonlyArray<Source> = [];
      return none;
    }
  }
});

const sessionUsage = Effect.fn("ManagerWake.sessionUsage")(function* (
  env: PluginEnv,
  running: ManagerTerminal,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = path.join(env.stateDir, "projects", running.project);
  const today = dayOf(yield* Clock.currentTimeMillis);
  const stamped = yield* Effect.forEach(yield* sessionFiles(env, running), (source) =>
    fs.stat(source.path).pipe(
      Effect.map((info) => ({
        source,
        modified: Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() }),
      })),
      Effect.orElseSucceed(() => ({ source, modified: 0 })),
    ),
  );
  const newestFirst = Arr.sort(
    stamped,
    Order.mapInput(Order.flip(Order.Number), (one: { readonly modified: number }) => one.modified),
  );
  const requests = new Map<string, Request>();
  let readNewest = false;
  // WARNING: only files written today and the newest are read, so a turn's end never rereads every past session.
  for (const { source, modified } of newestFirst) {
    if (readNewest && dayOf(modified) !== today) {
      break;
    }
    if (source.format === "codex" && (yield* codexCwdOf(source.path)) !== cwd) {
      continue;
    }
    readNewest = true;
    const text = yield* fs.readFileString(source.path).pipe(Effect.orElseSucceed(() => ""));
    for (const one of readSource(source, text).requests) {
      const kept = requests.get(one.key);
      if (one.parent === null && (kept === undefined || tokensOf(one) > tokensOf(kept))) {
        requests.set(one.key, one);
      }
    }
  }
  const all = [...requests.values()];
  let last: Request | undefined = undefined;
  for (const one of all) {
    if (last === undefined || one.at >= last.at) {
      last = one;
    }
  }
  const observedTtl = observedCacheTtlOf(all);
  return {
    tokens: Arr.reduce(
      Arr.filter(all, (one) => Number.isFinite(one.at) && dayOf(one.at) === today),
      0,
      (sum, one) => sum + tokensOf(one),
    ),
    context: last === undefined ? null : contextOf(last),
    cacheTtlMs: observedTtl === null ? null : Duration.toMillis(observedTtl),
  };
});

export const managersHear = Effect.fn("ManagerWake.hear")(function* (
  env: PluginEnv,
  runs: ReadonlyArray<{ readonly id: string; readonly project: string | null }>,
  heard: ReadonlyArray<string>,
) {
  const owners = new Set<string>();
  for (const run of runs) {
    if (run.project !== null && projectOfRun.get(run.id) !== run.project) {
      owners.add(run.project);
    }
    projectOfRun.set(run.id, run.project);
  }
  for (const run of heard) {
    const owner = ownerOf(run);
    if (owner !== null) {
      owners.add(owner);
    }
  }
  for (const project of owners) {
    yield* wakeManager(env, project, "news");
  }
});

export const MANAGER_REPLY = "manager-reply:";

export const managerReply = Effect.fn("ManagerWake.reply")(function* (
  env: PluginEnv,
  o: { readonly to: string; readonly words: string; readonly from?: string; readonly key: string },
) {
  const herd = yield* machineHerd(env);
  const from = o.from === undefined ? null : yield* readProject(o.from);
  return yield* appendNews(yield* newsPath(env.stateDir, herd), {
    key: `${MANAGER_REPLY}${o.key}`,
    run: "",
    text: `${from === null ? "A Manager" : `${from.name}'s Manager`}, to ${o.to}: ${o.words}`,
    significance: "consequential",
  });
});

export const managerReport = Effect.fn("ManagerWake.report")(function* (
  env: PluginEnv,
  project: string,
) {
  const record = yield* readProject(project);
  const lines = yield* managerJournal(env.stateDir, project);
  const wakes = Arr.flatMap(lines, (line) => {
    if (line.kind !== "wake") {
      return [];
    }
    const { kind: _, ...wake } = line;
    return [wake];
  });
  const choice =
    record === null
      ? null
      : yield* managerChoice(env, record).pipe(Effect.orElseSucceed(() => null));
  const live = yield* new Herdr(env).manager(project).pipe(Effect.orElseSucceed(() => undefined));
  const today = dayOf(yield* Clock.currentTimeMillis);
  const isToday = (at: string) => dayOf(epochMs(at)) === today;
  const usage = Option.getOrUndefined(Arr.findLast(lines, (line) => line.kind === "usage"));
  const wakesToday = Arr.filter(wakes, (wake) => isToday(wake.at));
  return {
    wakes: wakes.slice(-20),
    rotations: Arr.flatMap(lines, (line) =>
      line.kind === "rotated"
        ? [
            {
              at: line.at,
              cause: line.cause,
              harness: line.harness,
              model: line.model,
              effort: line.effort,
            },
          ]
        : [],
    ).slice(-20),
    agent:
      choice === null
        ? []
        : Arr.map(choice.chain, (one) => {
            const room = choice.room(one, undefined);
            return {
              harness: one.harness,
              model: launchModel(one),
              effort: one.effort,
              running: live !== undefined && runsOn(choice, one, live),
              ...(!room.room && { why: room.why }),
            };
          }),
    usage: {
      turns: Arr.filter(lines, (line) => line.kind === "ended" && isToday(line.at)).length,
      tokens: usage !== undefined && isToday(usage.at) ? usage.tokens : 0,
      context: usage?.context ?? null,
      perTurn:
        wakesToday.length === 0
          ? null
          : Arr.reduce(wakesToday, 0, (sum, wake) => sum + wake.items.length) / wakesToday.length,
    },
    held: (yield* heldFor(env, project)).items,
    policy: record?.wake ?? {},
  };
});
