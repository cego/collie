import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  Clock,
  Config,
  Duration,
  Effect,
  Option,
  Path,
  Queue,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { ManagerWake, NEWS_BATCH } from "./board-model";
import type { ManagerWokenBy, Significance } from "./board-model";
import { marked } from "./dispatcher";
import type { PluginEnv } from "./env";
import { Herdr } from "./herdr";
import type { AgentStatus, ManagerTerminal } from "./herdr";
import { appendJournal, readJournal } from "./journal";
import { managerTerminal, openManager } from "./manager";
import { append as appendNews, asText, newsPath, read as readNews, settle } from "./news";
import { pending, uncertain } from "./news";
import type { Item } from "./news";
import { isArchived, readProject } from "./project";
import type { ProjectRecord, WakePolicy } from "./project";
import { machineHerd } from "./steering";
import { readTask } from "./task";
import { epochMs, nowIso } from "./time";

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
  memos.set(project, {
    held: 0,
    working: false,
    ...(woke._tag === "Some" && { woke: { at: woke.value.at, by: woke.value.by } }),
    ...(ended._tag === "Some" && { lastTurnEnded: ended.value.at }),
  });
});

const conversationOf = (project: string) => `manager:${project}`;

// WARNING: filled from every side-jobs round's Runs, so an executor needs no Store to find whose News it is.
const taskOfRun = new Map<string, string>();

const ownerOf = Effect.fn("ManagerWake.ownerOf")(function* (run: string) {
  const id = taskOfRun.get(run);
  const task = id === undefined ? null : yield* readTask(id);
  return task?.project?.id ?? null;
});

export const heldFor = Effect.fn("ManagerWake.held")(function* (env: PluginEnv, project: string) {
  const herd = yield* machineHerd(env).pipe(Effect.orElseSucceed(() => null));
  if (herd === null) {
    const none: ReadonlyArray<Item> = [];
    return { file: null, items: none };
  }
  const file = yield* newsPath(env.stateDir, herd);
  const lines = yield* readNews(file);
  const conversation = conversationOf(project);
  const doubted = new Set(uncertain(lines, conversation));
  const owners = new Map<string, string | null>();
  const items: Array<Item> = [];
  for (const item of pending(lines, conversation, Number.POSITIVE_INFINITY).items) {
    if (doubted.has(item.key)) {
      continue;
    }
    if (!owners.has(item.run)) {
      owners.set(item.run, yield* ownerOf(item.run));
    }
    if (owners.get(item.run) === project) {
      items.push(item);
    }
  }
  return { file, items };
});

const warmFor = Config.Duration("COLLIE_MANAGER_WARM").pipe(
  Config.withDefault(Duration.minutes(5)),
  Effect.orDie,
);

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

// WARNING: one wake at a time per Project, so two triggers cannot deliver the same held items twice.
export const wakeManager = (env: PluginEnv, project: string, by: ManagerWokenBy, words?: string) =>
  lockOf(project)
    .withPermits(1)(
      Effect.gen(function* () {
        const record = yield* readProject(project);
        if (record === null || isArchived(record)) {
          const gone: WakeOutcome = "gone";
          return gone;
        }
        yield* recall(env.stateDir, project);
        const policy: WakePolicy = record.wake ?? {};
        const held = yield* heldFor(env, project);
        const herdr = new Herdr(env);
        const live = yield* herdr.manager(project).pipe(Effect.orElseSucceed(() => undefined));
        yield* remember(project, { held: held.items.length });
        const outcome = yield* decide(project, by, policy, held.items, live);
        if (outcome !== "woke") {
          return outcome;
        }
        return yield* deliver(env, record, by, held, live, words);
      }),
    )
    .pipe(
      Effect.catchCause((cause) => {
        const failed: WakeOutcome = "held";
        return Effect.as(Effect.logWarning("a Manager's wake failed", cause), failed);
      }),
    );

const decide = Effect.fn("ManagerWake.decide")(function* (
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
  if (by === "tell") {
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
    warmMs: Duration.toMillis(yield* warmFor),
  });
  return said(decided === "wake" ? "woke" : "held");
});

const deliver = Effect.fn("ManagerWake.deliver")(function* (
  env: PluginEnv,
  record: ProjectRecord,
  by: ManagerWokenBy,
  held: { readonly file: string | null; readonly items: ReadonlyArray<Item> },
  live: ManagerTerminal | undefined,
  words: string | undefined,
) {
  const herdr = new Herdr(env);
  const started = live === undefined;
  if (started) {
    yield* openManager(env, record);
  }
  const kept = held.items.length > NEWS_BATCH ? held.items.slice(-NEWS_BATCH) : held.items;
  const batch = { items: kept, omitted: held.items.length - kept.length };
  const told = words === undefined || words === "" ? [] : [words];
  const said =
    kept.length > 0
      ? [...told, `News from your Project:\n${asText(batch)}`]
      : told.length > 0
        ? told
        : [CHECK_IN_NOTHING];
  const at = yield* nowIso;
  const sent = yield* herdr.agentPrompt(
    managerTerminal(record.id),
    marked(Arr.join(said, "\n\n"), `manager-${record.id}-${epochMs(at)}`),
  );
  const delivery = sent === "observed" ? "read" : "uncertain";
  if (held.file !== null) {
    for (const item of kept) {
      yield* settle(held.file, item.key, delivery, conversationOf(record.id));
    }
  }
  const wake: typeof ManagerWake.Type = {
    at,
    by,
    items: kept,
    omitted: batch.omitted,
    delivery,
    ...(words !== undefined && words !== "" && { words }),
    ...(started && { rotation: "started" as const }),
  };
  yield* appendJournal(yield* journalOf(env.stateDir, record.id), LineJson, {
    kind: "wake",
    ...wake,
  });
  yield* remember(record.id, { woke: { at, by }, held: held.items.length - kept.length });
  const woke: WakeOutcome = "woke";
  return woke;
});

// WARNING: a turn is told ended by core's status leaving working, never by a timer.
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
          if (before !== "working" || one.status === "working") {
            return;
          }
          const at = yield* nowIso;
          yield* appendJournal(yield* journalOf(env.stateDir, one.project), LineJson, {
            kind: "ended",
            at,
          });
          yield* remember(one.project, { lastTurnEnded: at });
          yield* wakeManager(env, one.project, "turn");
        }),
      { discard: true },
    ),
  );
};

export const managersHear = Effect.fn("ManagerWake.hear")(function* (
  env: PluginEnv,
  runs: ReadonlyArray<{ readonly id: string; readonly task: string | null }>,
  heard: ReadonlyArray<string>,
) {
  for (const run of runs) {
    if (run.task !== null) {
      taskOfRun.set(run.id, run.task);
    }
  }
  const owners = new Set<string>();
  for (const run of new Set(heard)) {
    const owner = yield* ownerOf(run);
    if (owner !== null) {
      owners.add(owner);
    }
  }
  for (const project of owners) {
    yield* wakeManager(env, project, "news");
  }
});

export const managerReply = Effect.fn("ManagerWake.reply")(function* (
  env: PluginEnv,
  o: { readonly to: string; readonly words: string; readonly from?: string; readonly key: string },
) {
  const herd = yield* machineHerd(env);
  const from = o.from === undefined ? null : yield* readProject(o.from);
  return yield* appendNews(yield* newsPath(env.stateDir, herd), {
    key: `manager-reply:${o.key}`,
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
  return {
    wakes: wakes.slice(-20),
    held: (yield* heldFor(env, project)).items,
    policy: record?.wake ?? {},
  };
});
