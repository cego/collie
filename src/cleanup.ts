import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import {
  Clock,
  Duration,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Schema,
  Semaphore,
  flow,
  Result,
} from "effect";
import type { PlatformServices } from "./platform";
import type { Records } from "./records";
import { STOP } from "./controls";
import { RunRecords } from "./run-records";
import {
  FrontDoor,
  mrId,
  mrIdProject,
  mrLabel,
  sectionOf,
  Where,
  CleanupReport,
} from "./board-model";
import type { TaskView, CleanupItem, CleanupKept } from "./board-model";
import { herdrFailureReason } from "./herdr";
import type { AgentInfo, AgentStatus, Herdr } from "./herdr";
import { isOpen, removeTask, withTaskLock } from "./task";
import { CardRows } from "./card-rows";
import type { Archived } from "./card-rows";
import type { StillArchived } from "./store";
import type { TaskRecord } from "./task";
import { appendJournal, readJournal } from "./journal";
import { mrIdIn, projectHere, shell, whatItSaid } from "./mr";
import { everyRegistered, liveEntries, removeRegistered } from "./registry";
import type { AgentEntry } from "./registry";
import { settled } from "./runs";
import type { RunFacts } from "./runs";
import { epochMs, nowIso, took } from "./time";
import {
  isDestinationLock,
  isTheOneMade,
  judgeWorktrees,
  onBranch,
  PRUNE_FILE,
  WORKTREE_ARCHIVES_DIR,
} from "./worktree";
import type { Landed, Settling } from "./worktree";
import { Branches, branchKey } from "./branches";
import { mrOf, readForge, readMrStates } from "./merges";
import { latest, readDispositions } from "./disposition";
import { repositoryOf } from "./strategies";
import { forgetDeliveries, LEDGER_FILE, newestById, readLedger } from "./steering";
import { readQueue } from "./delivery-queue";
import { desktopVerdicts, trimUsage } from "./desktop";
import type { DesktopOwn } from "./desktop";
import { CONTROL_DIR, keptFor, putDownControl, readControl } from "./compaction";
import type { CompactionPorts } from "./compaction";
import type { Launched } from "./launches";
import { launchDir, launchesOf, readLaunches, stemOf } from "./launches";
import { endAgent, rootOf, runLog } from "./agent-end";
import { endLeftover, executableOf, inPaneOf, markedNow, markedProcesses } from "./agent-leftovers";
import type { AgentMark, MarkedProcess } from "./agent-leftovers";
import { COMPACTION_PORTS, lastTyped, transcriptOf } from "./compactors";
import { uploadsDir } from "./uploads";
import { finishedOnRecord } from "./cards";
import type { CheckProcessesApi, Leftover } from "./check-processes";
import { humanBytes } from "./bytes";
import { holderLives, lockHolder, withLock } from "./lock";
import { machineLockOf } from "./measurement";
import { once, readAudit } from "./audit";
import { resumesIn } from "./outcomes";
import { stringifyJson } from "./json";

export interface Sweeper {
  readonly kind: string;
  readonly judge: Effect.Effect<
    {
      remove: ReadonlyArray<CleanupItem>;
      keep: ReadonlyArray<CleanupKept>;
      retry?: ReadonlyArray<CleanupItem>;
    },
    never,
    PlatformServices | Records
  >;
  readonly remove: (
    item: CleanupItem,
  ) => Effect.Effect<
    { freed: number; archive?: string } | { kept: string },
    never,
    PlatformServices | Records
  >;
  readonly removeBatch?: (
    items: ReadonlyArray<CleanupItem>,
  ) => Effect.Effect<
    ReadonlyArray<{ freed: number; archive?: string } | { kept: string }>,
    never,
    PlatformServices | Records
  >;
}

export const sweepingWith = (fs: FileSystem.FileSystem) => (sweeper: Sweeper) => {
  const base: Sweeper = {
    kind: sweeper.kind,
    judge: Effect.provideService(sweeper.judge, FileSystem.FileSystem, fs),
    remove: (item) => Effect.provideService(sweeper.remove(item), FileSystem.FileSystem, fs),
  };
  if (sweeper.removeBatch === undefined) {
    return base;
  }
  const batch = sweeper.removeBatch;
  const returned: Sweeper = {
    ...base,
    removeBatch: (items) => Effect.provideService(batch(items), FileSystem.FileSystem, fs),
  };
  return returned;
};

const DAY_MS = 24 * 60 * 60_000;
const GENERATION_UNUSED_MS = 7 * DAY_MS;
const JOURNAL_KEEP_MS = 30 * DAY_MS;
const UPLOAD_KEEP_MS = 7 * DAY_MS;
export const JOURNAL = "cleanup.jsonl";

export const sizesOf = (paths: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sizes = new Map<string, number>();
    for (let at = 0; at < paths.length; at += 500) {
      const du = yield* shell("du", ["-sk", ...paths.slice(at, at + 500)], "/");
      for (const line of Str.split(du.stdout, "\n")) {
        const tab = Option.getOrElse(pipe(line, Str.indexOf("\t")), () => -1);
        if (tab > 0) {
          sizes.set(pipe(line, Str.slice(tab + 1)), Number.parseInt(line, 10) * 1024 || 0);
        }
      }
    }
    return Arr.map(paths, (path) => sizes.get(path) ?? 0);
  });

export const sizeOf = (path: string) => sizesOf([path]).pipe(Effect.map(([bytes]) => bytes ?? 0));

export const sweeping = Semaphore.makeUnsafe(1);
const sweepsUnderWay = new Map<string, Deferred.Deferred<Option.Option<CleanupReport>>>();
const lastJudged = new Map<string, CleanupReport>();

const KEEP_RECHECK_MS = 30 * 60_000;

type Cohort = { size: number };
type Pass = {
  readonly firsts: Record<"checkouts" | "runs" | "caches" | "tasks", Cohort>;
  readonly lapsed: Map<Cohort, Set<string>>;
};
const newPass = () => {
  const pass: Pass = {
    firsts: { checkouts: { size: 0 }, runs: { size: 0 }, caches: { size: 0 }, tasks: { size: 0 } },
    lapsed: new Map(),
  };
  return pass;
};

export const keptVerdicts = (limitMs = KEEP_RECHECK_MS) => ({
  limitMs,
  checkouts: new Map<
    string,
    {
      readonly stamp: string;
      readonly until: number;
      readonly reason: string;
      readonly on: string | undefined;
      readonly context?: string;
      readonly terminals?: ReadonlyArray<string>;
      readonly cohort?: Cohort;
    }
  >(),
  runs: new Map<
    string,
    {
      readonly ending: string;
      readonly until: number;
      readonly checkouts: ReadonlyArray<string>;
      readonly cohort?: Cohort;
    }
  >(),
  caches: new Map<
    string,
    {
      readonly stamp: string;
      readonly until: number;
      readonly live: string | undefined;
      readonly caches: ReadonlyArray<string>;
      readonly cohort?: Cohort;
    }
  >(),
  tasks: new Map<
    string,
    {
      readonly stamp: string;
      readonly until: number;
      readonly reason: string;
      readonly terminals: ReadonlyArray<string>;
      readonly cohort?: Cohort;
    }
  >(),
  pass: Option.none<Pass>(),
  outside: { at: Number.NaN, pass: newPass() },
});
export type KeptVerdicts = ReturnType<typeof keptVerdicts>;

export const beginPass = (kept: KeptVerdicts) =>
  Effect.sync(() => {
    const inPass: KeptVerdicts = { ...kept, pass: Option.some(newPass()) };
    return inPass;
  });

const passAt = (kept: KeptVerdicts, now: number) =>
  Option.getOrElse(kept.pass, () => {
    if (kept.outside.at !== now) {
      kept.outside.at = now;
      kept.outside.pass = newPass();
    }
    return kept.outside.pass;
  });

const lapses = (
  kept: KeptVerdicts,
  key: string,
  known: { readonly until: number; readonly cohort?: Cohort },
  now: number,
) => {
  const first = known.cohort;
  if (now < known.until || first === undefined) {
    return now >= known.until;
  }
  const { lapsed } = passAt(kept, now);
  const keys = lapsed.get(first) ?? new Set<string>();
  if (!keys.has(key) && keys.size >= Math.max(Math.floor(first.size / 2), 1)) {
    return false;
  }
  lapsed.set(first, keys.add(key));
  return true;
};

const UNASKED = "could not ask core what is live";

const checkoutStamp = (target: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const lstamp = (file: string) =>
      fs.lstat(file).pipe(
        Effect.map(
          (info) =>
            `${Option.getOrElse(info.ino, () => 0n)}:${Option.match(info.mtime, { onNone: () => 0, onSome: (at) => at.getTime() })}:${info.size}`,
        ),
        Effect.orElseSucceed(() => "-"),
      );
    const read = (file: string, otherwise: string) =>
      fs.readFileString(file).pipe(Effect.orElseSucceed(() => otherwise));
    const under = (dir: string, at: string) =>
      pipe(at, Str.startsWith("/")) ? at : `${dir}/${at}`;
    const pointed = /^gitdir: (.+)$/m.exec(yield* read(`${target}/.git`, ""))?.[1];
    const gitDir = pointed === undefined ? `${target}/.git` : under(target, pointed);
    const [parts, head, commondir] = yield* Effect.all(
      [
        Effect.forEach(
          [target, `${target}/.git`, gitDir, `${gitDir}/index`, `${gitDir}/locked`],
          lstamp,
          { concurrency: "unbounded" },
        ),
        read(`${gitDir}/HEAD`, "-"),
        read(`${gitDir}/commondir`, "."),
      ],
      { concurrency: "unbounded" },
    );
    const common = under(gitDir, Str.trim(commondir));
    const perWorktree = /^refs\/(?:worktree|bisect|rewritten)\//;
    const symbolic = (text: string) => /^ref: (.+)$/m.exec(text)?.[1];
    const commits = Effect.gen(function* () {
      const refs: Array<string> = [];
      for (let ref = symbolic(head); ref !== undefined && refs.length < 5;) {
        const main = /^main-worktree\/(.+)$/.exec(ref)?.[1];
        const at = yield* read(
          main !== undefined
            ? `${common}/${main}`
            : `${perWorktree.test(ref) ? gitDir : common}/${ref}`,
          "-",
        );
        refs.push(at);
        ref = symbolic(at);
      }
      return refs;
    });
    const [packed, chain] = yield* Effect.all([lstamp(`${common}/packed-refs`), commits], {
      concurrency: "unbounded",
    });
    return Arr.join([...parts, packed, head, ...chain], "|");
  });

const rememberedKeep: (
  kept: KeptVerdicts,
  target: string,
  now: number,
  check?: {
    readonly context?: string;
    readonly liveTerminals?: ReadonlySet<string> | null;
  },
) => Effect.Effect<string | undefined, never, FileSystem.FileSystem> = (kept, target, now, check) =>
  Effect.gen(function* () {
    const known = kept.checkouts.get(target);
    if (
      known === undefined ||
      lapses(kept, target, known, now) ||
      (check?.context !== undefined && known.context !== check.context) ||
      (known.terminals !== undefined &&
        known.terminals.length > 0 &&
        (check?.liveTerminals === undefined ||
          check.liveTerminals === null ||
          !Arr.some(known.terminals, (id) => check.liveTerminals!.has(id)))) ||
      (yield* checkoutStamp(target)) !== known.stamp
    ) {
      return undefined;
    }
    return known.on === undefined ||
      (yield* rememberedKeep(kept, known.on, now, check)) !== undefined
      ? known.reason
      : undefined;
  });

type FirstKeep = { readonly key: string; readonly settle: (until: number, cohort: Cohort) => void };

const settleIn =
  <V extends { readonly until: number; readonly cohort?: Cohort }>(
    map: Map<string, V>,
    key: string,
  ) =>
  (until: number, cohort: Cohort) => {
    const entry = map.get(key);
    if (entry !== undefined) {
      map.set(key, { ...entry, until, cohort });
    }
  };

const spreadFirstLapses = (
  kept: KeptVerdicts,
  kind: keyof Pass["firsts"],
  firsts: ReadonlyArray<FirstKeep>,
  now: number,
) => {
  const limitMs = kept.limitMs;
  if (limitMs <= 0) {
    return;
  }
  const first = passAt(kept, now).firsts[kind];
  first.size += firsts.length;
  for (const one of firsts) {
    const phase = Number(BigInt(Bun.hash(one.key)) % BigInt(limitMs));
    one.settle(now + ((((phase - now) % limitMs) + limitMs) % limitMs || limitMs), first);
  }
};

// WARNING: stamped after judging, since judging may itself touch the index; a change it hides only keeps longer.
const rememberKeep = (
  kept: KeptVerdicts,
  target: string,
  keep: {
    readonly reason: string;
    readonly on: string | undefined;
    readonly context?: string;
    readonly terminals?: ReadonlyArray<string>;
  },
  until: number,
) =>
  Effect.map(checkoutStamp(target), (stamp) => {
    kept.checkouts.set(target, { stamp, until, ...keep });
  });

export const cleanupLines = (report: CleanupReport, applied: boolean) =>
  Arr.join(
    [
      ...Arr.map(report.remove, (item) =>
        Arr.join(
          [
            applied ? "removed" : "would remove",
            item.kind,
            item.target,
            humanBytes(item.bytes),
            item.reason,
          ],
          "\t",
        ),
      ),
      ...Arr.map(report.keep, (item) =>
        Arr.join(["kept", item.kind, item.target, item.reason], "\t"),
      ),
      `${applied ? "freed" : "would free"}\t${humanBytes(report.bytes)}`,
    ],
    "\n",
  );

const SUMMARY_SAMPLE = 3;
const SUMMARY_GROUPS = 12;

export const cleanupSummaryLines = (
  report: CleanupReport,
  applied: boolean,
  opts?: { readonly sample?: number; readonly maxGroups?: number },
) => {
  const sample = opts?.sample ?? SUMMARY_SAMPLE;
  const maxGroups = opts?.maxGroups ?? SUMMARY_GROUPS;
  const groups = new Map<
    string,
    { readonly kind: string; readonly reason: string; readonly targets: Array<string> }
  >();
  for (const item of report.keep) {
    const key = `${item.kind}\0${item.reason}`;
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.targets.push(item.target);
    } else {
      groups.set(key, { kind: item.kind, reason: item.reason, targets: [item.target] });
    }
  }
  const ordered = [...groups.values()].sort((a, b) => b.targets.length - a.targets.length);
  const shownGroups = ordered.slice(0, maxGroups);
  const hiddenGroups = ordered.slice(maxGroups);
  const keptLines = Arr.map(shownGroups, (group) => {
    if (group.targets.length === 1) {
      return Arr.join(["kept", group.kind, group.targets[0]!, group.reason], "\t");
    }
    const shown = group.targets.slice(0, sample);
    const more = group.targets.length - shown.length;
    const targets =
      more > 0
        ? `${group.targets.length} items (${Arr.join(shown, ", ")}, …and ${more} more)`
        : `${group.targets.length} items (${Arr.join(shown, ", ")})`;
    return Arr.join(["kept", group.kind, targets, group.reason], "\t");
  });
  if (hiddenGroups.length > 0) {
    const hiddenItems = Arr.reduce(hiddenGroups, 0, (sum, group) => sum + group.targets.length);
    keptLines.push(`kept\t…and ${hiddenGroups.length} more groups (${hiddenItems} items)`);
  }
  return Arr.join(
    [
      ...Arr.map(report.remove, (item) =>
        Arr.join(
          [
            applied ? "removed" : "would remove",
            item.kind,
            item.target,
            humanBytes(item.bytes),
            item.reason,
          ],
          "\t",
        ),
      ),
      ...keptLines,
      `${applied ? "freed" : "would free"}\t${humanBytes(report.bytes)}`,
    ],
    "\n",
  );
};

const SLOW_CLEANUP_MS = 2000;

type Sweepers<E, R> = ReadonlyArray<Sweeper> | Effect.Effect<ReadonlyArray<Sweeper>, E, R>;

const timedJudging = <A, E, R, F, Q>(
  what: "listing" | "sweep",
  sweepers: Sweepers<F, Q>,
  body: (
    sweepers: ReadonlyArray<Sweeper>,
    judgeOf: (sweeper: Sweeper) => Sweeper["judge"],
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const spent = new Map<string, number>();
    const judgeOf = (sweeper: Sweeper) =>
      Effect.timed(sweeper.judge).pipe(
        Effect.map(([duration, judged]) => {
          spent.set(sweeper.kind, (spent.get(sweeper.kind) ?? 0) + Duration.toMillis(duration));
          return judged;
        }),
      );
    let gathering: number | undefined;
    const gathered = Effect.isEffect(sweepers)
      ? Effect.timed(sweepers).pipe(
          Effect.map(([duration, all]) => {
            gathering = Duration.toMillis(duration);
            return all;
          }),
        )
      : Effect.succeed(sweepers);
    const [duration, result] = yield* Effect.timed(
      Effect.flatMap(gathered, (all) => body(all, judgeOf)),
    );
    const total = Duration.toMillis(duration);
    if (total > SLOW_CLEANUP_MS) {
      const kinds = Arr.join(
        Arr.map(
          [...spent].sort(([, a], [, b]) => b - a),
          ([kind, ms]) => `${kind} ${ms} ms`,
        ),
        ", ",
      );
      const gatheringSaid = gathering === undefined ? "" : `gathering took ${gathering} ms; `;
      yield* Effect.logWarning(
        `the cleanup ${what} took ${total} ms; ${gatheringSaid}judging took ${kinds}`,
      );
    }
    return result;
  });

export const judge = <E = never, R = never>(sweepers: Sweepers<E, R>, stateDir: string) =>
  Effect.suspend(() => {
    const last = lastJudged.get(stateDir);
    return sweepsUnderWay.has(stateDir) && last !== undefined
      ? Effect.succeed(last)
      : Effect.tap(judging(sweepers), (judged) =>
          Effect.sync(() => lastJudged.set(stateDir, judged)),
        );
  });

const judging = <E, R>(sweepers: Sweepers<E, R>) =>
  timedJudging("listing", sweepers, (sweepers, judgeOf) =>
    Effect.gen(function* () {
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      for (const sweeper of sweepers) {
        const judged = yield* judgeOf(sweeper);
        remove.push(...judged.remove);
        keep.push(...judged.keep);
      }
      const returned: CleanupReport = { remove, keep, bytes: total(remove) };
      return returned;
    }),
  );

const total = (items: ReadonlyArray<CleanupItem>) =>
  Arr.reduce(items, 0, (sum, item) => sum + item.bytes);

export const SweptBy = Schema.Union([
  Schema.Literal("host"),
  Schema.Struct({
    origin: FrontDoor,
    request: Schema.String,
    from: Schema.optionalKey(Where),
    conversation: Schema.optionalKey(Schema.String),
    said: Schema.optionalKey(Schema.String),
  }),
]);
export type SweptBy = typeof SweptBy.Type;

const JournalLine = Schema.Struct({
  at: Schema.String,
  by: SweptBy,
  kind: Schema.String,
  target: Schema.String,
  bytes: Schema.Finite,
  reason: Schema.String,
  archive: Schema.optionalKey(Schema.String),
});
const JournalJson = Schema.fromJsonString(JournalLine);

const DB_SWEEPER_KINDS: ReadonlySet<string> = new Set([
  "task",
  "usage-events",
  "cluster-messages",
  "registered-agent",
]);

export const sweep = <E = never, R = never>(
  sweepers: Sweepers<E, R>,
  stateDir: string,
  by: SweptBy,
) =>
  timedJudging("sweep", sweepers, (sweepers, judgeOf) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const journal = path.join(stateDir, JOURNAL);
      const removed: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      let freedDbRows = false;
      for (const sweeper of sweepers) {
        const judged = yield* judgeOf(sweeper);
        const retried = new Set(Arr.map(judged.retry ?? [], (item) => item.target));
        keep.push(...Arr.filter(judged.keep, (one) => !retried.has(one.target)));
        const todo = [...judged.remove, ...(judged.retry ?? [])];
        const recordOutcome = (
          item: CleanupItem,
          outcome: { freed: number; archive?: string } | { kept: string },
        ) =>
          Effect.gen(function* () {
            if ("kept" in outcome) {
              keep.push({
                kind: item.kind,
                target: item.target,
                reason: outcome.kept,
              });
              return;
            }
            if (DB_SWEEPER_KINDS.has(item.kind)) {
              freedDbRows = true;
            }
            const reason =
              outcome.archive !== undefined && !pipe(item.reason, Str.includes(outcome.archive))
                ? `${item.reason} (archived to ${outcome.archive})`
                : item.reason;
            const gone = { ...item, bytes: outcome.freed, reason };
            removed.push(gone);
            const entry: typeof JournalLine.Type =
              outcome.archive === undefined
                ? { at: yield* nowIso, by, ...gone }
                : { at: yield* nowIso, by, ...gone, archive: outcome.archive };
            yield* appendJournal(journal, JournalJson, entry).pipe(Effect.ignore);
          });
        if (sweeper.removeBatch !== undefined && todo.length > 0) {
          const outcomes = yield* sweeper.removeBatch(todo);
          for (let at = 0; at < todo.length; at += 1) {
            yield* recordOutcome(todo[at]!, outcomes[at] ?? { kept: "already gone" });
          }
        } else {
          for (const item of todo) {
            yield* recordOutcome(item, yield* sweeper.remove(item));
          }
        }
      }
      if (freedDbRows) {
        yield* RunRecords.use((records) => records.reclaimSpace?.(2000) ?? Effect.void).pipe(
          Effect.ignore,
        );
      }
      yield* trimJournal(journal);
      const returned: CleanupReport = {
        remove: removed,
        keep,
        bytes: total(removed),
      };
      return returned;
    }),
  );

// WARNING: a sweep asked while another runs in the same state directory answers with that one's report.
export const sweepJoining = <E, R>(
  sweepers: Effect.Effect<ReadonlyArray<Sweeper>, E, R>,
  stateDir: string,
  by: SweptBy,
  asked?: Deferred.Deferred<Option.Option<CleanupReport>>,
) =>
  Effect.suspend(() => {
    const swept = sweeping.withPermit(sweep(sweepers, stateDir, by));
    const underWay = asked ?? sweepsUnderWay.get(stateDir);
    if (underWay !== undefined) {
      return Effect.flatMap(
        Deferred.await(underWay),
        Option.match({ onNone: () => swept, onSome: Effect.succeed }),
      );
    }
    const done = Deferred.makeUnsafe<Option.Option<CleanupReport>>();
    sweepsUnderWay.set(stateDir, done);
    return swept.pipe(
      Effect.tap((report) =>
        Effect.sync(() => lastJudged.set(stateDir, { remove: [], keep: report.keep, bytes: 0 })),
      ),
      Effect.onExit((exit) =>
        Effect.sync(() => sweepsUnderWay.delete(stateDir)).pipe(
          Effect.andThen(
            Deferred.succeed(done, Exit.isSuccess(exit) ? Option.some(exit.value) : Option.none()),
          ),
        ),
      ),
    );
  });

// WARNING: once begun a sweep finishes and records its report even if its caller goes away.
export const sweepAsked = <E, R>(
  trail: string,
  line: Omit<Parameters<typeof once>[1], "result" | "more">,
  sweepers: Effect.Effect<ReadonlyArray<Sweeper>, E, R>,
  stateDir: string,
  by: SweptBy,
) =>
  Effect.suspend(() => {
    const underWay = sweepsUnderWay.get(stateDir);
    return Effect.uninterruptible(
      once(
        trail,
        { ...line, result: CleanupReport },
        sweepJoining(sweepers, stateDir, by, underWay),
      ),
    );
  });

const trimJournal = (file: string) =>
  Effect.gen(function* () {
    const lines = yield* readJournal(file, JournalJson);
    const since = (yield* Clock.currentTimeMillis) - JOURNAL_KEEP_MS;
    const kept = Arr.filter(lines, (line) => epochMs(line.at) >= since);
    if (kept.length === lines.length) {
      return;
    }
    const fs = yield* FileSystem.FileSystem;
    const encode = flow(Schema.encodeResult(JournalJson), Result.getOrThrow);
    const tmp = `${file}.${process.pid}.tmp`;
    yield* fs.writeFileString(
      tmp,
      Arr.join(
        Arr.map(kept, (line) => `${encode(line)}\n`),
        "",
      ),
    );
    yield* fs.rename(tmp, file);
  }).pipe(Effect.ignore);

export const collieCache = () =>
  `${Bun.env.XDG_CACHE_HOME || `${Bun.env.HOME ?? Bun.env.TMPDIR ?? "/tmp"}/.cache`}/collie`;

export const generationsDir = () => `${collieCache()}/entries/generations`;

export const generationsSweeper: (dir: string) => Sweeper = (dir) => {
  const kind = "generation";
  const unusedFor = (target: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const info = yield* fs.stat(target).pipe(Effect.option);
      if (Option.isNone(info) || info.value.type !== "Directory") {
        return null;
      }
      const used = Option.getOrNull(info.value.mtime)?.getTime() ?? 0;
      return (yield* Clock.currentTimeMillis) - used;
    });
  const days = (ms: number) => Math.floor(ms / DAY_MS);
  return {
    kind,
    judge: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      for (const name of names) {
        const target = `${dir}/${name}`;
        const unused = yield* unusedFor(target);
        if (unused === null) {
          continue;
        }
        if (unused < GENERATION_UNUSED_MS) {
          keep.push({
            kind,
            target,
            reason: `used ${days(unused)} day(s) ago`,
          });
        } else {
          remove.push({
            kind,
            target,
            bytes: 0,
            reason: `unused for ${days(unused)} days`,
          });
        }
      }
      const sizes = yield* sizesOf(Arr.map(remove, (item) => item.target));
      return {
        remove: Arr.map(remove, (item, at) => ({
          ...item,
          bytes: sizes[at] ?? 0,
        })),
        keep,
      };
    }),
    remove: (item) =>
      Effect.gen(function* () {
        const unused = yield* unusedFor(item.target);
        if (unused === null) {
          return { kept: "already gone" };
        }
        if (unused < GENERATION_UNUSED_MS) {
          return { kept: "used again since it was judged" };
        }
        const bytes = yield* sizeOf(item.target);
        const fs = yield* FileSystem.FileSystem;
        const gone = yield* fs.remove(item.target, { recursive: true }).pipe(Effect.result);
        return gone._tag === "Success" ? { freed: bytes } : { kept: String(gone.failure) };
      }),
  };
};

const FINISHED_GRACE_MS = 60 * 60_000;

export const settlingOf = (opts: {
  stateDir: string;
  runs: ReadonlyArray<RunFacts>;
  views: ReadonlyArray<TaskView> | null;
  tasks: ReadonlyArray<TaskRecord>;
  protect: ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const states = yield* readMrStates(opts.stateDir);
    const forge = yield* readForge(opts.stateDir);
    const branches = yield* Branches.use((rows) => rows.all).pipe(
      Effect.orElseSucceed(() => new Map()),
    );
    const views = opts.views ?? [];
    const viewOf = new Map(Arr.map(views, (view) => [view.id, view]));
    const landedAt = new Map<string, Landed>();
    const landedOn = new Map<string, Landed>();
    const openOn = new Map<string, string>();
    const owedAt = new Set<string>();
    const owedOn = new Set<string>();
    const reposOf = new Map<string, ReadonlyArray<string>>();
    const remoteCache = new Map<string, string | null>();
    const remoteSlugOf = (dir: string) =>
      Effect.gen(function* () {
        if (dir === "") {
          return null;
        }
        const cached = remoteCache.get(dir);
        if (cached !== undefined) {
          return cached;
        }
        const exists = yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false));
        const slug = exists
          ? yield* projectHere(dir, shell).pipe(
              Effect.map((found) =>
                found === null || found === "" ? null : Str.toLowerCase(found),
              ),
              Effect.orElseSucceed(() => null),
            )
          : null;
        remoteCache.set(dir, slug);
        return slug;
      });
    const repoKeysFor = (run: RunFacts, id: string | null) =>
      Effect.gen(function* () {
        const synced = branches.get(branchKey(run.cwd, run.branch))?.project ?? null;
        const known =
          synced !== null && synced !== ""
            ? Str.toLowerCase(synced)
            : id !== null
              ? Str.toLowerCase(mrIdProject(id))
              : null;
        const slug =
          known ??
          (yield* remoteSlugOf(run.cwd)) ??
          (run.project !== run.cwd ? yield* remoteSlugOf(run.project) : null);
        return slug !== null ? [slug] : run.project !== "" ? [run.project] : [];
      });
    for (const run of opts.runs) {
      const mr = mrOf(run);
      const label = mr === null ? null : mrLabel(mr);
      const id = mr === null ? null : yield* mrIdIn(mr, run.cwd, shell);
      const state = id === null ? undefined : states.get(id);
      const branch = run.branch ?? run.worktree?.branch ?? "";
      const keys = yield* repoKeysFor(run, id);
      reposOf.set(run.id, keys);
      const view =
        viewOf.get(run.task ?? run.id) ??
        Arr.findFirst(views, (one) => Arr.some(one.children, (child) => child.run === run.id)).pipe(
          Option.getOrUndefined,
        );
      const item = Option.getOrUndefined(Arr.findFirst(view?.mrs ?? [], (one) => one.id === id));
      // WARNING: a Task keeps what it still owes, whatever its Run's line says.
      const owed = opts.views === null || (view !== undefined && !view.landed);
      const openLabel = state === "open" && branch !== "" ? label : null;
      if (owed) {
        if (run.worktree !== null) {
          owedAt.add(run.worktree.path);
        }
        if (branch !== "") {
          for (const key of keys) {
            owedOn.add(onBranch(key, branch));
          }
        }
        if (openLabel !== null) {
          for (const key of keys) {
            openOn.set(onBranch(key, branch), openLabel);
          }
        }
        continue;
      }
      const head = id === null ? null : (forge.get(id)?.head ?? null);
      // WARNING: only a merge's head is on the remote; a closed merge request's head never landed.
      const heads =
        head !== null && state !== undefined && state !== "open" && state !== "closed"
          ? [head]
          : [];
      const settledBy =
        item?.settled ??
        latest(yield* readDispositions(run.dir).pipe(Effect.orElseSucceed(() => [])))?.kind ??
        null;
      const landed: Landed | null =
        state !== undefined && state !== "open"
          ? {
              why: `${state === "closed" ? "closed" : "merged"} in ${label}`,
              heads,
            }
          : settledBy === null
            ? null
            : { why: `${settledBy}, as recorded`, heads };
      if (landed === null) {
        if (openLabel !== null) {
          for (const key of keys) {
            openOn.set(onBranch(key, branch), openLabel);
          }
        }
        continue;
      }
      if (run.worktree !== null) {
        landedAt.set(run.worktree.path, landed);
      }
      if (branch !== "") {
        for (const key of keys) {
          landedOn.set(onBranch(key, branch), landed);
        }
      }
    }
    for (const path of owedAt) {
      landedAt.delete(path);
    }
    for (const key of owedOn) {
      landedOn.delete(key);
    }
    for (const run of opts.runs) {
      if (
        run.worktree === null ||
        owedAt.has(run.worktree.path) ||
        landedAt.has(run.worktree.path)
      ) {
        continue;
      }
      const branch = run.branch ?? run.worktree.branch;
      if (branch === "") {
        continue;
      }
      for (const key of reposOf.get(run.id) ?? []) {
        const branchKeyId = onBranch(key, branch);
        if (owedOn.has(branchKeyId)) {
          continue;
        }
        const found = landedOn.get(branchKeyId);
        if (found !== undefined) {
          landedAt.set(run.worktree.path, found);
          break;
        }
      }
    }
    const taskHolds = new Map<string, string>();
    for (const path of owedAt) {
      taskHolds.set(path, "its Task still owes work");
    }
    const now = yield* Clock.currentTimeMillis;
    const finishedAWhile = (view: TaskView | undefined) =>
      view !== undefined &&
      sectionOf(view) === "finished" &&
      view.ended !== null &&
      now - view.ended >= FINISHED_GRACE_MS;
    for (const run of opts.runs) {
      if (run.worktree?.created_by_collie !== true || run.task === null) {
        continue;
      }
      const task = Option.getOrUndefined(Arr.findFirst(opts.tasks, (one) => one.id === run.task));
      if (task !== undefined && isOpen(task) && !finishedAWhile(viewOf.get(task.id))) {
        taskHolds.set(run.worktree.path, "its Task is still open");
      }
    }
    const returned: Settling = {
      owedAt,
      owedOn,
      landedAt,
      landedOn,
      openOn,
      taskHolds,
      protect: new Set(opts.protect),
      reposOf,
    };
    return returned;
  });

const settlingContextOf = (
  runs: ReadonlyArray<RunFacts>,
  settling: Settling | undefined,
  target: string,
) => {
  const on = Arr.filter(runs, (run) => run.worktree?.path === target || run.cwd === target);
  const branches = Arr.sort(
    Arr.dedupe(
      Arr.flatMap(on, (run) => {
        const branch = run.branch ?? run.worktree?.branch ?? "";
        if (branch === "") {
          return [];
        }
        const mr = mrOf(run);
        const parsedId = mr === null ? null : mrId(mr);
        const repoKeys = Arr.dedupe([
          ...(settling?.reposOf?.get(run.id) ?? []),
          ...(parsedId === null ? [] : [Str.toLowerCase(mrIdProject(parsedId))]),
          ...(run.project === "" ? [] : [run.project]),
        ]);
        const matched = Arr.map(repoKeys, (key) => onBranch(key, branch));
        if (settling === undefined || settling.reposOf !== undefined) {
          return matched;
        }
        const suffix = `\n${branch}`;
        const fromSettling = Arr.filter(
          [...settling.owedOn, ...settling.landedOn.keys(), ...settling.openOn.keys()],
          (key) => Str.endsWith(suffix)(key),
        );
        return [...matched, ...fromSettling];
      }),
    ),
    Str.Order,
  );
  return stringifyJson([
    Arr.map(on, (run) => [run.id, run.state]),
    settling === undefined
      ? null
      : [
          settling.owedAt.has(target),
          settling.landedAt.get(target) ?? null,
          settling.taskHolds.get(target) ?? null,
          settling.protect.has(target),
          Arr.map(branches, (key) => [
            settling.owedOn.has(key),
            settling.landedOn.get(key) ?? null,
            settling.openOn.get(key) ?? null,
          ]),
        ],
  ]);
};

export const worktreesSweeper: (opts: {
  herdr: Herdr;
  stateDir: string;
  runs: ReadonlyArray<RunFacts>;
  registered: ReadonlyArray<AgentEntry>;
  cwd: string;
  now?: number | undefined;
  abandonCleanMs?: number | undefined;
  abandonDirtyMs?: number | undefined;
  // WARNING: read when judging, so a Task closed earlier in the same sweep counts as closed.
  settling?: Effect.Effect<Settling, never, PlatformServices | Records>;
  kept?: KeptVerdicts;
  bypassCache?: boolean;
}) => Sweeper = (opts) => {
  const kind = "worktree";
  return {
    kind,
    judge: Effect.gen(function* () {
      const settling = opts.settling === undefined ? undefined : yield* opts.settling;
      const kept = opts.bypassCache === true ? undefined : opts.kept;
      const now = yield* Clock.currentTimeMillis;
      const served = new Set<string>();
      const round = yield* judgeWorktrees({
        ...opts,
        settling,
        dryRun: true,
        remembered: (path: string) =>
          kept === undefined
            ? Effect.undefined
            : Effect.map(
                rememberedKeep(kept, path, now, {
                  context: settlingContextOf(opts.runs, settling, path),
                }),
                (reason) => {
                  if (reason !== undefined) {
                    served.add(path);
                  }
                  return reason;
                },
              ),
      });
      const firsts: Array<FirstKeep> = [];
      for (const one of round.judged) {
        if (kept === undefined || served.has(one.path)) {
          continue;
        }
        if (one.why === undefined && one.keep !== undefined && one.keep !== UNASKED) {
          if (!kept.checkouts.has(one.path)) {
            firsts.push({ key: one.path, settle: settleIn(kept.checkouts, one.path) });
          }
          yield* rememberKeep(
            kept,
            one.path,
            {
              reason: one.keep,
              on: undefined,
              context: settlingContextOf(opts.runs, settling, one.path),
            },
            now + kept.limitMs,
          );
        } else {
          kept.checkouts.delete(one.path);
        }
      }
      if (kept !== undefined) {
        spreadFirstLapses(kept, "checkouts", firsts, now);
      }
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      if (round.busy) {
        keep.push({
          kind,
          target: opts.stateDir,
          reason: "another sweep is judging worktrees",
        });
      }
      for (const one of round.judged) {
        if (one.why !== undefined) {
          remove.push({
            kind,
            target: one.path,
            bytes: yield* sizeOf(one.path),
            reason: one.why,
          });
        } else {
          keep.push({ kind, target: one.path, reason: one.keep ?? "kept" });
        }
      }
      return { remove, keep };
    }),
    remove: (item) =>
      Effect.gen(function* () {
        const bytes = yield* sizeOf(item.target);
        const settling = opts.settling === undefined ? undefined : yield* opts.settling;
        const round = yield* judgeWorktrees({
          ...opts,
          settling,
          only: item.target,
        });
        const one = Option.getOrUndefined(
          Arr.findFirst(round.judged, (judged) => judged.path === item.target),
        );
        if (one?.removed === true) {
          return one.archive === undefined
            ? { freed: bytes }
            : { freed: bytes, archive: one.archive };
        }
        return {
          kept: one?.keep ?? (round.busy ? "another sweep is removing it" : "gone"),
        };
      }),
  };
};

const RECEIPT_KEEP_MS = 30 * DAY_MS;

const changedToday = (path: string) =>
  shell("find", [path, "-mmin", "-1440", "-print", "-quit"], "/").pipe(
    Effect.map((found) => found.code !== 0 || Str.trim(found.stdout) !== ""),
  );

const KEPT_KINDS = new Set([
  "host.db",
  "host.db-wal",
  "host.db-shm",
  "host.db-journal",
  "host.lock",
  "host.sock",
  "host.out",
  "host.out.1",
  "installation",
  "installation.new",
  PRUNE_FILE,
  JOURNAL,
  "cleanup",
  "settings",
  "tasks",
  "herd",
  "board",
  "steering",
  CONTROL_DIR,
  "compaction-locks",
  "generations",
  "renovate-repositories",
  "measurements",
  "uploads",
  WORKTREE_ARCHIVES_DIR,
  "files",
  "claude.json.bak",
  "running-checks",
  "finished-checks",
  "check-output",
]);
const MARKER_KINDS = ["stop", "hold", "parked", "awaiting", "notified"];
const MARKER = new RegExp(`^(?:${Arr.join(MARKER_KINDS, "|")})\\.(.+)$`);
const DEAD = /^(?:events\..*\.log|plans)$/;

export const stateSweeper: (stateDir: string, rows: ReadonlySet<string>) => Sweeper = (
  stateDir,
  rows,
) => {
  const kind = "state";
  // WARNING: a child Run's files belong to its root Run.
  const owned = (run: string) => rows.has(run) || rows.has(Str.split(run, ".")[0] ?? run);
  const quiet = (target: string, why: string) =>
    Effect.map(changedToday(target), (changed) =>
      changed ? { keep: "changed in the last day" } : { remove: why },
    );
  const rowless = "no Run has a row for it";

  const verdict: (
    target: string,
  ) => Effect.Effect<{ remove: string } | { keep: string } | null, never, PlatformServices> = (
    target,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rel = Str.split(pipe(target, Str.slice(stateDir.length + 1)), "/");
      const [top, name = "", file] = rel;
      if (rel.length === 1) {
        if (
          KEPT_KINDS.has(top) ||
          pipe(top, Str.startsWith(`${PRUNE_FILE}.`)) ||
          isDestinationLock(top)
        ) {
          return null;
        }
        if (top === "runs" || top === "agents" || top === "evidence" || top === "requests") {
          return null;
        }
        if (top === "schedules") {
          return { keep: "the Schedules this host fires" };
        }
        if (pipe(top, Str.startsWith(`${JOURNAL}.`))) {
          return null;
        }
        if (DEAD.test(top)) {
          return yield* quiet(target, "nothing reads it any more");
        }
        const marker = MARKER.exec(top)?.[1];
        if (marker !== undefined) {
          return owned(marker) ? null : yield* quiet(target, rowless);
        }
        return { keep: "not a kind Collie knows" };
      }
      if (top === "requests") {
        if (file === undefined) {
          return null;
        }
        const info = yield* fs.stat(target).pipe(Effect.option);
        if (Option.isNone(info)) {
          return null;
        }
        const written = Option.getOrNull(info.value.mtime)?.getTime() ?? 0;
        return (yield* Clock.currentTimeMillis) - written > RECEIPT_KEEP_MS
          ? { remove: "a receipt over 30 days old" }
          : null;
      }
      if (rel.length !== 2) {
        return null;
      }
      if (top === "runs" && name === ".seq") {
        return yield* quiet(target, "nothing reads it any more");
      }
      if (owned(name)) {
        return null;
      }
      if (top === "agents") {
        if (pipe(name, Str.endsWith(".json")) || name === "deliveries.log") {
          return null;
        }
        const inside = yield* fs.readDirectory(target).pipe(
          Effect.orElseSucceed(() => {
            const returned: ReadonlyArray<string> = [];
            return returned;
          }),
        );
        // WARNING: imported into host.db; a later release deletes it, not this sweep.
        if (inside.includes(LEDGER_FILE)) {
          return null;
        }
      }
      return yield* quiet(target, rowless);
    });

  const entries = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const list = (dir: string) =>
      fs.readDirectory(dir).pipe(
        Effect.map((names) => Arr.map(names, (name) => `${dir}/${name}`)),
        Effect.orElseSucceed(() => {
          const returned: Array<string> = [];
          return returned;
        }),
      );
    const out = yield* list(stateDir);
    for (const dir of ["runs", "agents", "evidence"]) {
      out.push(...(yield* list(`${stateDir}/${dir}`)));
    }
    for (const op of yield* list(`${stateDir}/requests`)) {
      out.push(...(yield* list(op)));
    }
    return out;
  });

  return {
    kind,
    judge: Effect.gen(function* () {
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      for (const target of yield* entries) {
        const judged = yield* verdict(target);
        if (judged === null) {
          continue;
        }
        if ("keep" in judged) {
          keep.push({ kind, target, reason: judged.keep });
        } else {
          remove.push({ kind, target, bytes: 0, reason: judged.remove });
        }
      }
      const sizes = yield* sizesOf(Arr.map(remove, (item) => item.target));
      return {
        remove: Arr.map(remove, (item, at) => ({
          ...item,
          bytes: sizes[at] ?? 0,
        })),
        keep,
      };
    }),
    remove: (item) => removeIf(item.target, verdict(item.target)),
  };
};

// WARNING: an upload not asked for in a week; a Run given one holds its own copy.
export const uploadsSweeper: (stateDir: string) => Sweeper = (stateDir) => {
  const kind = "upload";
  const root = uploadsDir(stateDir);
  const verdict = (target: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const info = yield* fs.stat(target).pipe(Effect.option);
      const at = Option.getOrNull(Option.flatMap(info, (one) => one.mtime));
      if (at === null) {
        return null;
      }
      return (yield* Clock.currentTimeMillis) - at.getTime() > UPLOAD_KEEP_MS
        ? { remove: "not asked for in a week" }
        : null;
    });
  return {
    kind,
    judge: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const remove: Array<CleanupItem> = [];
      for (const name of yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []))) {
        if (!/^[0-9a-f]{64}$/.test(name)) {
          continue;
        }
        const target = `${root}/${name}`;
        const judged = yield* verdict(target);
        if (judged !== null) {
          remove.push({
            kind,
            target,
            bytes: yield* sizeOf(target),
            reason: judged.remove,
          });
        }
      }
      return { remove, keep: [] };
    }),
    remove: (item) => removeIf(item.target, verdict(item.target)),
  };
};

const removeIf = (
  target: string,
  verdict: Effect.Effect<{ remove: string } | { keep: string } | null, never, PlatformServices>,
) =>
  Effect.gen(function* () {
    const now = yield* verdict;
    if (now === null) {
      return { kept: "nothing to remove any more" };
    }
    if ("keep" in now) {
      return { kept: now.keep };
    }
    const bytes = yield* sizeOf(target);
    const fs = yield* FileSystem.FileSystem;
    const gone = yield* fs.remove(target, { recursive: true }).pipe(Effect.result);
    return gone._tag === "Success" ? { freed: bytes } : { kept: String(gone.failure) };
  });

// WARNING: nothing is judged where core will not list its agents.
export const compactionSweeper: (
  stateDir: string,
  sessions: ReadonlyArray<Herdr>,
  ports?: CompactionPorts,
  stopMs?: number,
) => Sweeper = (stateDir, sessions, ports = COMPACTION_PORTS, stopMs?) => {
  const kind = "compaction";
  const root = `${stateDir}/${CONTROL_DIR}`;
  const listed = Effect.gen(function* () {
    const names = new Set<string>();
    for (const session of sessions) {
      const agents = yield* session.agentList().pipe(Effect.option);
      if (Option.isNone(agents)) {
        return null;
      }
      for (const agent of agents.value) {
        names.add(agent.name);
      }
    }
    return names;
  });
  return {
    kind,
    judge: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
      const live = yield* listed;
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      const retry: Array<CleanupItem> = [];
      for (const name of names) {
        const target = `${root}/${name}`;
        if (live === null) {
          keep.push({
            kind,
            target,
            reason: "could not ask core what is live",
          });
        } else if (!live.has(name)) {
          const record = yield* readControl(stateDir, name).pipe(Effect.orElseSucceed(() => null));
          const kept = record === null ? null : yield* keptFor(record);
          if (kept !== null) {
            keep.push({ kind, target, reason: kept });
            retry.push({ kind, target, bytes: 0, reason: kept });
          } else {
            remove.push({
              kind,
              target,
              bytes: 0,
              reason: "core no longer lists its agent",
            });
          }
        }
      }
      const sizes = yield* sizesOf(Arr.map(remove, (item) => item.target));
      return {
        remove: Arr.map(remove, (item, at) => ({
          ...item,
          bytes: sizes[at] ?? 0,
        })),
        keep,
        retry,
      };
    }),
    remove: (item) =>
      Effect.gen(function* () {
        const live = yield* listed;
        const name = pipe(item.target, Str.slice(root.length + 1));
        if (live === null) {
          return { kept: "could not ask core what is live" };
        }
        if (live.has(name)) {
          return { kept: "core lists its agent again" };
        }
        const bytes = yield* sizeOf(item.target);
        const kept = yield* putDownControl(
          { stateDir, ports, stopMs, log: () => Effect.void },
          name,
          Effect.map(listed, (now) => now === null || now.has(name)),
        ).pipe(Effect.orElseSucceed(() => "its controls are in use"));
        return kept === null ? { freed: bytes } : { kept };
      }),
  };
};

export const runnersSweeper: (dir: string, running: string) => Sweeper = (dir, running) => {
  const kind = "runner";
  const versionOf = (name: string) => /^(?:collie-)?(.+)$/.exec(name)?.[1] ?? null;
  const verdicts = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const names = Arr.filter(
      yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => [])),
      (name) => Bun.semver.satisfies(versionOf(name) ?? "", "*"),
    );
    const versions = Arr.map(names, (name) => versionOf(name)!);
    const newest = Arr.reduce<string, string | null>(versions, null, (best, v) =>
      best === null || Bun.semver.order(v, best) > 0 ? v : best,
    );
    return Arr.map(names, (name) => {
      const version = versionOf(name)!;
      const target = `${dir}/${name}`;
      return version === running
        ? { target, keep: "the running version" }
        : version === newest
          ? { target, keep: "the newest" }
          : { target, remove: "neither the running version nor the newest" };
    });
  });
  return {
    kind,
    judge: Effect.gen(function* () {
      const all = yield* verdicts;
      const remove = Arr.flatMap(all, (one) =>
        "remove" in one ? [{ kind, target: one.target, bytes: 0, reason: one.remove! }] : [],
      );
      const keep = Arr.flatMap(all, (one) =>
        "keep" in one ? [{ kind, target: one.target, reason: one.keep! }] : [],
      );
      const sizes = yield* sizesOf(Arr.map(remove, (item) => item.target));
      return {
        remove: Arr.map(remove, (item, at) => ({
          ...item,
          bytes: sizes[at] ?? 0,
        })),
        keep,
      };
    }),
    remove: (item) =>
      removeIf(
        item.target,
        Effect.map(verdicts, (all) => {
          const one = Option.getOrUndefined(
            Arr.findFirst(all, (each) => each.target === item.target),
          );
          return one === undefined
            ? null
            : "remove" in one
              ? { remove: one.remove! }
              : { keep: one.keep };
        }),
      ),
  };
};

export type IdleSince = Map<string, number>;

const IDLE: ReadonlySet<string | null> = new Set<AgentStatus>(["idle", "done"]);

export type FinishedSince = Map<string, number>;

export const noteIdle = (
  idle: IdleSince,
  agents: ReadonlyArray<{ terminalId: string | null; status: string | null }>,
  now: number,
) => {
  for (const { terminalId, status } of agents) {
    if (terminalId === null) {
      continue;
    }
    if (!IDLE.has(status)) {
      idle.delete(terminalId);
    } else if (!idle.has(terminalId)) {
      idle.set(terminalId, now);
    }
  }
};

export const forgetGone = (idle: IdleSince, terminals: ReadonlySet<string>) => {
  for (const key of idle.keys()) {
    if (!terminals.has(key)) {
      idle.delete(key);
    }
  }
};

const QUEUED: ReadonlySet<string> = new Set(["reserved", "deferred"]);

export const idleAgentsSweeper: (opts: {
  stateDir: string;
  sessions: ReadonlyArray<{
    readonly herd: string | null;
    readonly herdr: Herdr;
  }>;
  runs: ReadonlyArray<RunFacts>;
  idle: IdleSince;
  finishedSince: FinishedSince;
  idleCloseMs: number;
  ports?: CompactionPorts;
  stopMs?: number;
}) => Sweeper = (opts) => {
  const kind = "idle-agent";
  const targetOf = (agent: string, runId: string) => `${agent} of ${runId}`;
  const minutes = (ms: number) => Math.floor(ms / 60_000);

  // WARNING: a Disposition settles the work, so a superseded Run parked forever still lets its agents go unless resumed after that Disposition.
  const over = (run: RunFacts) =>
    settled(run)
      ? Effect.succeed(true)
      : Effect.gen(function* () {
          const disposed = latest(
            yield* readDispositions(run.dir).pipe(Effect.orElseSucceed(() => [])),
          );
          if (disposed === null) {
            return false;
          }
          const resumed = Arr.map(
            resumesIn(yield* readAudit(run.dir).pipe(Effect.orElseSucceed(() => []))),
            (one) => epochMs(one.at),
          ).sort((a, b) => a - b);
          const last = resumed.at(-1);
          return last === undefined || last <= epochMs(disposed.at);
        });

  const candidates = Effect.gen(function* () {
    const live = new Set<string>();
    const named: Array<{ run: RunFacts; launched: Launched }> = [];
    const now = yield* Clock.currentTimeMillis;
    const ended = new Set<string>();
    for (const run of opts.runs) {
      if (yield* over(run)) {
        ended.add(run.id);
      }
    }
    for (const run of opts.runs) {
      if (!ended.has(run.id)) {
        opts.finishedSince.delete(run.id);
      } else if (!opts.finishedSince.has(run.id)) {
        opts.finishedSince.set(run.id, now);
      }
    }
    for (const run of opts.runs) {
      for (const launched of yield* readLaunches(run.id)) {
        if (ended.has(run.id)) {
          named.push({ run, launched });
        } else if (launched.terminalId !== undefined) {
          live.add(launched.terminalId);
        }
      }
    }
    const listings = yield* Effect.forEach(opts.sessions, (session) =>
      Effect.option(session.herdr.agentList()).pipe(
        Effect.map((agents) => ({
          session,
          live: Option.getOrElse(agents, () => []),
          listed: Option.isSome(agents),
        })),
      ),
    );
    const seen = Arr.flatMap(listings, (one) => one.live);
    noteIdle(opts.idle, seen, now);
    if (Arr.every(listings, (one) => one.listed)) {
      forgetGone(opts.idle, new Set(Arr.map(seen, (one) => one.terminalId)));
    }

    const found: Array<{
      run: RunFacts;
      launched: Launched;
      at: AgentInfo;
      session: (typeof opts.sessions)[number];
    }> = [];
    for (const { run, launched } of named) {
      for (const { session, live: here } of listings) {
        const at = Option.getOrUndefined(
          Arr.findFirst(
            here,
            (one) => one.name === launched.agent && one.terminalId === launched.terminalId,
          ),
        );
        if (at === undefined || live.has(at.terminalId)) {
          continue;
        }
        if (Arr.some(found, (one) => one.at.terminalId === at.terminalId)) {
          continue;
        }
        found.push({ run, launched, at, session });
      }
    }
    return found;
  });

  // WARNING: a Run that resumed and ended again between sweeps counts from its latest end.
  const lastFinished = (run: RunFacts, now: number) =>
    Effect.gen(function* () {
      const card = yield* finishedOnRecord(run.dir).pipe(Effect.orElseSucceed(() => null));
      const stop = yield* RunRecords.use((records) => records.control(STOP, run.id));
      const stopped = stop === null || stop === "" ? 0 : epochMs(stop);
      return Math.max(
        opts.finishedSince.get(run.id) ?? now,
        card === null ? 0 : epochMs(card),
        Number.isFinite(stopped) ? stopped : 0,
      );
    });

  type Candidate = Effect.Success<typeof candidates>[number];

  const verdict: (
    one: Candidate,
  ) => Effect.Effect<{ keep: string } | { idleFor: number }, never, PlatformServices | Records> = (
    one,
  ) =>
    Effect.gen(function* () {
      if (!IDLE.has(one.at.status)) {
        return { keep: one.at.status ?? "unknown" };
      }
      const now = yield* Clock.currentTimeMillis;
      const since = opts.idle.get(one.at.terminalId) ?? now;
      const finished =
        one.run.finished === null ? yield* lastFinished(one.run, now) : epochMs(one.run.finished);
      const typed = yield* lastTyped(opts.stateDir, one.launched.agent).pipe(Effect.option);
      if (Option.isNone(typed)) {
        return { keep: "what was typed into it could not be read" };
      }
      const idleFor = now - Math.max(since, finished, typed.value);
      if (idleFor < opts.idleCloseMs) {
        return {
          keep:
            typed.value > Math.max(since, finished)
              ? `a person typed into it ${minutes(idleFor)} min ago`
              : `idle ${minutes(idleFor)} of ${minutes(opts.idleCloseMs)} min`,
        };
      }
      const ledger = yield* readLedger(one.at.terminalId);
      if (Arr.some([...newestById(ledger).values()], (delivery) => QUEUED.has(delivery.state))) {
        return { keep: "a Delivery to it is queued" };
      }
      const queued = yield* readQueue(launchDir(opts.stateDir, one.run.id)).pipe(Effect.option);
      if (Option.isNone(queued)) {
        return { keep: "its delivery queue could not be read" };
      }
      if (Arr.some(queued.value, (delivery) => delivery.result === null)) {
        return { keep: "a Delivery to it is queued" };
      }
      const stems = Arr.map(
        Arr.filter(
          yield* readLaunches(one.run.id),
          (launched) => launched.agent === one.launched.agent,
        ),
        (launched) => `ask-${stemOf(launched)}-`,
      );
      if (
        Arr.some(one.run.asking, (asked) =>
          Arr.some(stems, (stem) => pipe(asked.name, Str.startsWith(stem))),
        )
      ) {
        return { keep: "a question it asked is open" };
      }
      return { idleFor };
    });

  return {
    kind,
    judge: Effect.gen(function* () {
      const found = yield* candidates;
      if (opts.idleCloseMs <= 0) {
        return { remove: [], keep: [] };
      }
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      for (const one of found) {
        const target = targetOf(one.launched.agent, one.run.id);
        const judged = yield* verdict(one);
        if ("keep" in judged) {
          keep.push({ kind, target, reason: judged.keep });
        } else {
          remove.push({
            kind,
            target,
            bytes: 0,
            reason: `idle for ${minutes(judged.idleFor)} min`,
          });
        }
      }
      return { remove, keep };
    }),
    remove: (item) =>
      Effect.gen(function* () {
        if (opts.idleCloseMs <= 0) {
          return { kept: "idle agents are never closed" };
        }
        const one = Option.getOrUndefined(
          Arr.findFirst(
            yield* candidates,
            (candidate) => targetOf(candidate.launched.agent, candidate.run.id) === item.target,
          ),
        );
        if (one === undefined) {
          return { kept: "already gone" };
        }
        const judged = yield* verdict(one);
        if ("keep" in judged) {
          return { kept: judged.keep };
        }
        const transcript = yield* transcriptOf(opts.stateDir, one.launched.agent);
        const why = `idle for ${minutes(judged.idleFor)} min; ${
          transcript === null
            ? "its harness reported no transcript"
            : `its transcript is at ${transcript}`
        }`;
        const ended = yield* endAgent(
          {
            herdr: one.session.herdr,
            ports: opts.ports ?? COMPACTION_PORTS,
            stateDir: opts.stateDir,
            stopMs: opts.stopMs,
            log: runLog(opts.stateDir, one.run.id),
          },
          one.launched,
          why,
          "close",
        ).pipe(
          Effect.catchTags({
            AgentsUnlisted: () => Effect.succeed({ kept: "could not ask core what is open" }),
            PaneOpen: (failure) => Effect.succeed({ kept: herdrFailureReason(failure.cause) }),
          }),
        );
        if ("kept" in ended) {
          return ended;
        }
        if (ended._tag === "Closed") {
          return ended.ended ? { freed: 0 } : { kept: "already gone" };
        }
        return { kept: ended.reason };
      }),
  };
};

export const renovateClonesSweeper: (stateDir: string, runs: ReadonlyArray<RunFacts>) => Sweeper = (
  stateDir,
  runs,
) => {
  const kind = "renovate-clone";
  const root = `${stateDir}/renovate-repositories`;
  const used = new Set(
    Arr.flatMap(runs, (run) => {
      const repository = repositoryOf(run.settled)?.value ?? "";
      return repository === "" ? [] : [Bun.hash(repository).toString(16)];
    }),
  );
  const verdict: (
    target: string,
  ) => Effect.Effect<{ remove: string } | { keep: string } | null, never, PlatformServices> = (
    target,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false)))) {
        return null;
      }
      if (used.has(pipe(target, Str.slice(root.length + 1)))) {
        return { keep: "a Run with a row cut a checkout from it" };
      }
      const listed = yield* shell("git", ["worktree", "list", "--porcelain"], target);
      if (listed.code !== 0) {
        return { keep: "git could not list its checkouts" };
      }
      const checkouts = Arr.filter(
        Arr.map(
          Arr.filter(Str.split(listed.stdout, "\n"), (line) =>
            pipe(line, Str.startsWith("worktree ")),
          ),
          (line) => pipe(line, Str.slice("worktree ".length)),
        ),
        (path) => path !== target,
      );
      for (const path of checkouts) {
        if (yield* fs.exists(path).pipe(Effect.orElseSucceed(() => true))) {
          return { keep: `a checkout cut from it is still on disk (${path})` };
        }
      }
      return { remove: "no Run uses it and no checkout of it is left" };
    });
  return {
    kind,
    judge: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      for (const name of names) {
        const target = `${root}/${name}`;
        const judged = yield* verdict(target);
        if (judged === null) {
          continue;
        }
        if ("keep" in judged) {
          keep.push({ kind, target, reason: judged.keep });
        } else {
          remove.push({ kind, target, bytes: 0, reason: judged.remove });
        }
      }
      const sizes = yield* sizesOf(Arr.map(remove, (item) => item.target));
      return {
        remove: Arr.map(remove, (item, at) => ({
          ...item,
          bytes: sizes[at] ?? 0,
        })),
        keep,
      };
    }),
    remove: (item) => removeIf(item.target, verdict(item.target)),
  };
};

export const measurementTreesSweeper: (
  stateDir: string,
  runs: ReadonlyArray<RunFacts>,
) => Sweeper = (stateDir, runs) => {
  const kind = "measurement-tree";
  const root = `${stateDir}/measurements/trees`;
  const lock = machineLockOf(stateDir);
  const MEASURING = "a Measurement is running on this Machine";
  const live = new Set(
    Arr.map(
      Arr.filter(runs, (run) => !settled(run)),
      (run) => run.id,
    ),
  );
  const verdict: (
    target: string,
  ) => Effect.Effect<{ remove: string } | { keep: string } | null, never, PlatformServices> = (
    target,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false)))) {
        return null;
      }
      const run = Str.split(pipe(target, Str.slice(root.length + 1)), "/")[0] ?? "";
      return live.has(run)
        ? { keep: `${run} may measure on it again` }
        : { remove: `${run} has ended, so nothing measures on it` };
    });
  return {
    kind,
    judge: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const holder = yield* lockHolder(lock);
      const measuring = holder !== null && (yield* holderLives(holder));
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      for (const run of yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []))) {
        for (const tree of yield* fs
          .readDirectory(`${root}/${run}`)
          .pipe(Effect.orElseSucceed(() => []))) {
          const target = `${root}/${run}/${tree}`;
          const judged = yield* verdict(target);
          if (judged === null) {
            continue;
          }
          if (measuring) {
            keep.push({ kind, target, reason: MEASURING });
          } else if ("keep" in judged) {
            keep.push({ kind, target, reason: judged.keep });
          } else {
            remove.push({ kind, target, bytes: 0, reason: judged.remove });
          }
        }
      }
      const sizes = yield* sizesOf(Arr.map(remove, (item) => item.target));
      return {
        remove: Arr.map(remove, (item, at) => ({
          ...item,
          bytes: sizes[at] ?? 0,
        })),
        keep,
      };
    }),
    // WARNING: a Measurement holds the lock from before its tree is made until it ends.
    remove: (item) =>
      withLock(
        lock,
        Effect.succeed({ kept: MEASURING }),
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const common = yield* shell(
            "git",
            ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            item.target,
          );
          const freed = yield* removeIf(item.target, verdict(item.target));
          if (common.code === 0) {
            yield* shell("git", ["--git-dir", Str.trim(common.stdout), "worktree", "prune"], "/");
          }
          const parent = pipe(
            item.target,
            Str.slice(
              0,
              Option.getOrElse(pipe(item.target, Str.lastIndexOf("/")), () => -1),
            ),
          );
          if (
            (yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => ["?"]))).length === 0
          ) {
            yield* fs.remove(parent, { recursive: true }).pipe(Effect.ignore);
          }
          return freed;
        }),
        0,
      ).pipe(Effect.catch((error) => Effect.succeed({ kept: String(error) }))),
  };
};

// WARNING: nothing is judged where core will not list its agents, since a settled Run's agent can still be steered.
export const runCheckoutsSweeper: (opts: {
  runs: ReadonlyArray<RunFacts>;
  sessions: ReadonlyArray<{ readonly herdr: Pick<Herdr, "agentList"> }>;
  kept?: KeptVerdicts;
  bypassCache?: boolean;
}) => Sweeper = (opts) => {
  const kind = "run-checkout";
  const ended = Arr.filter(opts.runs, settled);
  const open = Effect.gen(function* () {
    const terminals = new Set<string>();
    for (const session of opts.sessions) {
      const agents = yield* session.herdr.agentList().pipe(Effect.option);
      if (Option.isNone(agents)) {
        return null;
      }
      for (const agent of agents.value) {
        if (agent.terminalId !== undefined) {
          terminals.add(agent.terminalId);
        }
      }
    }
    return terminals;
  });
  const checkoutsIn: (
    dir: string,
  ) => Effect.Effect<ReadonlyArray<string>, never, PlatformServices> = (dir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const found: Array<string> = [];
      for (const name of yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []))) {
        const path = `${dir}/${name}`;
        const linked = Option.isSome(yield* fs.readLink(path).pipe(Effect.option));
        const info = yield* fs.stat(path).pipe(Effect.option);
        if (name === ".git" || linked || Option.isNone(info) || info.value.type !== "Directory") {
          continue;
        }
        found.push(...(yield* checkoutsIn(path)));
        if (yield* fs.exists(`${path}/.git`).pipe(Effect.orElseSucceed(() => false))) {
          found.push(path);
        }
      }
      return found;
    });
  const gitPathOf = (target: string, which: string) =>
    Effect.map(shell("git", ["rev-parse", "--path-format=absolute", which], target), (ran) =>
      ran.code === 0 && pipe(ran.stdout, Str.endsWith("\n"))
        ? pipe(ran.stdout, Str.slice(0, -1))
        : null,
    );
  const gitDirsOf = (target: string) =>
    Effect.gen(function* () {
      const dir = yield* gitPathOf(target, "--git-dir");
      const common = yield* gitPathOf(target, "--git-common-dir");
      return dir === null || common === null ? null : { linked: dir !== common, common };
    });
  const usedBy = (
    run: RunFacts,
    target: string,
    removing: ReadonlySet<string>,
    pending: ReadonlySet<string>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dirs = yield* gitDirsOf(target);
      if (dirs === null || dirs.linked) {
        return null;
      }
      const listed = yield* shell("git", ["worktree", "list", "--porcelain", "-z"], target);
      if (listed.code !== 0) {
        return { keep: "git could not list its checkouts" };
      }
      const left: Array<string> = [];
      for (const path of Arr.drop(
        Arr.map(
          Arr.filter(Str.split(listed.stdout, "\0"), (line) =>
            pipe(line, Str.startsWith("worktree ")),
          ),
          (line) => pipe(line, Str.slice("worktree ".length)),
        ),
        1,
      )) {
        if (
          !removing.has(path) &&
          (yield* fs.exists(path).pipe(Effect.orElseSucceed(() => true)))
        ) {
          left.push(path);
        }
      }
      const outside = Arr.findFirst(left, (path) => !pipe(path, Str.startsWith(`${run.dir}/`)));
      if (Option.isSome(outside)) {
        return { keep: `a checkout of it outside ${run.id} still uses it (${outside.value})` };
      }
      if (Arr.some(left, (path) => pending.has(path))) {
        return { wait: true as const };
      }
      return left[0] === undefined
        ? null
        : { keep: `a worktree of it is kept (${left[0]})`, on: left[0] };
    });
  const verdictOf = (
    run: RunFacts,
    target: string,
    live: ReadonlySet<string> | null,
    removing: ReadonlySet<string>,
    pending: ReadonlySet<string>,
  ) =>
    Effect.gen(function* () {
      if (live === null) {
        return { keep: "could not ask core what is live" };
      }
      const launches = yield* readLaunches(run.id).pipe(Effect.orElseSucceed(() => []));
      const alive = Arr.flatMap(launches, (one) =>
        one.terminalId !== undefined && live.has(one.terminalId) ? [one.terminalId] : [],
      );
      if (alive.length > 0) {
        return { keep: `an agent of ${run.id} is still open`, terminals: alive };
      }
      const returned:
        | { keep: string; on?: string; terminals?: ReadonlyArray<string> }
        | { remove: string }
        | { wait: true } = (yield* usedBy(run, target, removing, pending)) ?? {
        remove: `${run.id} has ended and none of its agents is open`,
      };
      return returned;
    });
  return {
    kind,
    judge: Effect.gen(function* () {
      const liveOnce = yield* Effect.cached(open);
      const fs = yield* FileSystem.FileSystem;
      const stillCheckouts = (paths: ReadonlyArray<string>) =>
        Effect.map(
          Effect.forEach(paths, (path) =>
            fs.exists(`${path}/.git`).pipe(Effect.orElseSucceed(() => false)),
          ),
          Arr.every(Boolean),
        );
      const kept = opts.bypassCache === true ? undefined : opts.kept;
      const now = yield* Clock.currentTimeMillis;
      const remembered = (target: string) =>
        kept === undefined
          ? Effect.undefined
          : Effect.gen(function* () {
              const known = kept.checkouts.get(target);
              const needsLive = known?.terminals !== undefined && known.terminals.length > 0;
              return yield* rememberedKeep(
                kept,
                target,
                now,
                needsLive ? { liveTerminals: yield* liveOnce } : undefined,
              );
            });
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      const firstWalks: Array<FirstKeep> = [];
      const firstKeeps: Array<FirstKeep> = [];
      for (const run of ended) {
        const ending = `${run.state}|${run.finished}`;
        const known = kept?.runs.get(run.dir);
        const walked =
          known !== undefined &&
          known.ending === ending &&
          kept !== undefined &&
          !lapses(kept, run.dir, known, now)
            ? known
            : undefined;
        if (walked !== undefined) {
          const still = yield* Effect.forEach(walked.checkouts, (target) =>
            Effect.map(remembered(target), (reason) =>
              reason === undefined ? undefined : { kind, target, reason },
            ),
          );
          const all = Arr.filter(still, (one) => one !== undefined);
          if (all.length === walked.checkouts.length) {
            keep.push(...all);
            continue;
          }
        }
        const reused =
          walked !== undefined && (yield* stillCheckouts(walked.checkouts))
            ? walked.checkouts
            : undefined;
        const found = reused ?? (yield* checkoutsIn(run.dir));
        const pending = new Set(found);
        const fresh = new Map<
          string,
          { reason: string; on: string | undefined; terminals?: ReadonlyArray<string> }
        >();
        let allKept = true;
        const removing = new Set<string>();
        let decided = true;
        while (pending.size > 0 && decided) {
          decided = false;
          for (const target of pending) {
            const within = (path: string) => pipe(path, Str.startsWith(`${target}/`));
            if (Arr.some([...pending], within)) {
              continue;
            }
            const inside = Arr.findFirst(keep, (one) => within(one.target));
            const before = Option.isSome(inside) ? undefined : yield* remembered(target);
            const verdict = Option.isSome(inside)
              ? {
                  keep: `a checkout inside it is kept (${inside.value.target})`,
                  on: inside.value.target,
                }
              : before !== undefined
                ? { keep: before }
                : yield* verdictOf(run, target, yield* liveOnce, removing, pending);
            if ("wait" in verdict) {
              continue;
            }
            pending.delete(target);
            decided = true;
            if ("keep" in verdict) {
              keep.push({ kind, target, reason: verdict.keep });
              if (before === undefined && verdict.keep !== UNASKED) {
                const on = "on" in verdict ? verdict.on : undefined;
                const terminals = "terminals" in verdict ? verdict.terminals : undefined;
                fresh.set(
                  target,
                  terminals === undefined
                    ? { reason: verdict.keep, on }
                    : { reason: verdict.keep, on, terminals },
                );
              } else if (before === undefined) {
                allKept = false;
                kept?.checkouts.delete(target);
              }
            } else {
              allKept = false;
              kept?.checkouts.delete(target);
              removing.add(target);
              remove.push({ kind, target, bytes: 0, reason: verdict.remove });
            }
          }
        }
        for (const target of pending) {
          allKept = false;
          kept?.checkouts.delete(target);
          keep.push({ kind, target, reason: "its checkouts wait on each other" });
        }
        if (kept !== undefined) {
          for (const [target, keep] of fresh) {
            if (!kept.checkouts.has(target)) {
              firstKeeps.push({ key: target, settle: settleIn(kept.checkouts, target) });
            }
            yield* rememberKeep(kept, target, keep, now + kept.limitMs);
          }
          if (!allKept) {
            kept.runs.delete(run.dir);
          } else if (reused === undefined) {
            if (!kept.runs.has(run.dir)) {
              firstWalks.push({ key: run.dir, settle: settleIn(kept.runs, run.dir) });
            }
            kept.runs.set(run.dir, { ending, until: now + kept.limitMs, checkouts: found });
          }
        }
      }
      if (kept !== undefined) {
        spreadFirstLapses(kept, "runs", firstWalks, now);
        spreadFirstLapses(kept, "checkouts", firstKeeps, now);
      }
      const sizes = yield* sizesOf(Arr.map(remove, (item) => item.target));
      return {
        remove: Arr.map(remove, (item, at) => ({ ...item, bytes: sizes[at] ?? 0 })),
        keep,
      };
    }),
    remove: (item) =>
      Effect.gen(function* () {
        const run = Option.getOrUndefined(
          Arr.findFirst(ended, (one) => pipe(item.target, Str.startsWith(`${one.dir}/`))),
        );
        if (run === undefined) {
          return { kept: "no settled Run holds it" };
        }
        const fs = yield* FileSystem.FileSystem;
        if (!(yield* fs.exists(item.target).pipe(Effect.orElseSucceed(() => false)))) {
          return { kept: "nothing to remove any more" };
        }
        if (!(yield* fs.exists(`${item.target}/.git`).pipe(Effect.orElseSucceed(() => false)))) {
          return { kept: "it is not a checkout any more" };
        }
        const nested = yield* checkoutsIn(item.target);
        if (nested.length > 0) {
          return { kept: `a checkout inside it is still there (${nested[0]})` };
        }
        const judged = yield* verdictOf(run, item.target, yield* open, new Set(), new Set());
        const verdict = "wait" in judged ? { keep: "a worktree of it is still there" } : judged;
        const dirs = yield* gitDirsOf(item.target);
        if ("keep" in verdict || dirs === null || !dirs.linked) {
          return yield* removeIf(item.target, Effect.succeed(verdict));
        }
        const bytes = yield* sizeOf(item.target);
        const removed = yield* shell(
          "git",
          ["--git-dir", dirs.common, "worktree", "remove", "--force", "--force", item.target],
          "/",
        );
        return removed.code === 0
          ? { freed: bytes }
          : { kept: whatItSaid(removed) || "git could not remove the worktree" };
      }),
  };
};

const CACHE_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";

export const buildCachesSweeper: (
  runs: Effect.Effect<ReadonlyArray<RunFacts>, never, PlatformServices>,
  kept?: KeptVerdicts,
) => Sweeper = (runs, kept) => {
  const kind = "build-cache";
  const checkouts = Effect.gen(function* () {
    const all = yield* runs;
    const liveIn = new Map<string, string>();
    for (const run of Arr.filter(all, (one) => !settled(one))) {
      for (const path of [run.cwd, run.worktree?.path]) {
        if (path !== undefined && !liveIn.has(path)) {
          liveIn.set(path, run.id);
        }
      }
    }
    const made = new Set<string>();
    for (const run of all) {
      if (
        run.worktree !== null &&
        !made.has(run.worktree.path) &&
        (yield* isTheOneMade(run.worktree.path, run.worktree))
      ) {
        made.add(run.worktree.path);
      }
    }
    return Arr.map([...made], (path) => ({ path, live: liveIn.get(path) }));
  });
  const cachesIn = (checkout: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const listed = yield* shell(
        "git",
        ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
        checkout,
      );
      if (listed.code !== 0) {
        return null;
      }
      const caches: Array<string> = [];
      for (const entry of Str.split(listed.stdout, "\0")) {
        if (pipe(entry, Str.endsWith("/"))) {
          const dir = `${checkout}/${pipe(entry, Str.slice(0, -1))}`;
          const tag = yield* fs
            .readFileString(`${dir}/CACHEDIR.TAG`)
            .pipe(Effect.orElseSucceed(() => ""));
          if (pipe(tag, Str.startsWith(CACHE_SIGNATURE))) {
            caches.push(dir);
          }
        }
      }
      return caches;
    });
  const reasonOf: (live: string | undefined) => { remove: string } | { keep: string } = (live) =>
    live === undefined
      ? { remove: "no live Run works in this checkout" }
      : { keep: `${live} still works in this checkout` };
  const verdict = (target: string) =>
    Effect.gen(function* () {
      const checkout = Option.getOrUndefined(
        Arr.findFirst(yield* checkouts, (one) => pipe(target, Str.startsWith(`${one.path}/`))),
      );
      if (checkout === undefined || (yield* cachesIn(checkout.path))?.includes(target) !== true) {
        return null;
      }
      return reasonOf(checkout.live);
    });
  return {
    kind,
    judge: Effect.gen(function* () {
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      const now = yield* Clock.currentTimeMillis;
      const firsts: Array<FirstKeep> = [];
      const current = yield* checkouts;
      for (const checkout of current) {
        const stamp = kept === undefined ? undefined : yield* checkoutStamp(checkout.path);
        const known = kept?.caches.get(checkout.path);
        const reused =
          known !== undefined &&
          known.live === checkout.live &&
          stamp === known.stamp &&
          kept !== undefined &&
          !lapses(kept, checkout.path, known, now)
            ? known.caches
            : undefined;
        const found = reused ?? (yield* cachesIn(checkout.path));
        if (found === null) {
          kept?.caches.delete(checkout.path);
          continue;
        }
        const judged = reasonOf(checkout.live);
        for (const target of found) {
          if ("keep" in judged) {
            keep.push({ kind, target, reason: judged.keep });
          } else {
            remove.push({ kind, target, bytes: 0, reason: judged.remove });
          }
        }
        if (kept === undefined || reused !== undefined) {
          continue;
        }
        if (
          stamp !== undefined &&
          ("keep" in judged || found.length === 0) &&
          (yield* checkoutStamp(checkout.path)) === stamp
        ) {
          if (!kept.caches.has(checkout.path)) {
            firsts.push({ key: checkout.path, settle: settleIn(kept.caches, checkout.path) });
          }
          kept.caches.set(checkout.path, {
            stamp,
            until: now + kept.limitMs,
            live: checkout.live,
            caches: found,
          });
        } else {
          kept.caches.delete(checkout.path);
        }
      }
      if (kept !== undefined) {
        const present = new Set(Arr.map(current, (checkout) => checkout.path));
        for (const path of kept.caches.keys()) {
          if (!present.has(path)) {
            kept.caches.delete(path);
          }
        }
        spreadFirstLapses(kept, "caches", firsts, now);
      }
      const sizes = yield* sizesOf(Arr.map(remove, (item) => item.target));
      return {
        remove: Arr.map(remove, (item, at) => ({
          ...item,
          bytes: sizes[at] ?? 0,
        })),
        keep,
      };
    }),
    remove: (item) => removeIf(item.target, verdict(item.target)),
  };
};

const RETAIN_MS = 30 * DAY_MS;
const USAGE_EVENTS_KEEP_MS = 30 * DAY_MS;
const USAGE_EVENTS_BATCH = 50;
const CLUSTER_KEEP_MS = 7 * DAY_MS;
const CLUSTER_PRUNE_BATCH = 50;
const TERMINAL_CLUSTER_STATES: ReadonlySet<string> = new Set(["succeeded", "ended", "failed"]);

export const clusterMessagesSweeper: (opts: {
  facts: Effect.Effect<RetentionFacts, never, PlatformServices>;
}) => Sweeper = (opts) => {
  const kind = "cluster-messages";
  return {
    kind,
    judge: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const facts = yield* opts.facts;
      const candidates: Array<string> = [];
      for (const run of facts.runs) {
        // WARNING: never prune stopped or parked History Runs; they remain resumable until forgotten.
        if (!TERMINAL_CLUSTER_STATES.has(run.state) || run.parked !== null || run.park != null) {
          continue;
        }
        const card = run.task ?? run.id;
        const archived = facts.archived.get(card)?.archived ?? null;
        if (archived !== null && now - archived >= CLUSTER_KEEP_MS) {
          candidates.push(run.id);
        }
      }
      if (candidates.length === 0) {
        return { remove: [], keep: [] };
      }
      const prunable = yield* RunRecords.use((records) =>
        records.clusterPrunable !== undefined
          ? records.clusterPrunable(candidates, CLUSTER_PRUNE_BATCH)
          : Effect.succeed([]),
      );
      return {
        remove: Arr.map(prunable, (one) => ({
          kind,
          target: one.execution,
          bytes: one.bytes,
          reason: "terminal Run archived over 7 days ago",
        })),
        keep: [],
      };
    }),
    remove: (item) =>
      RunRecords.use((records) =>
        records.pruneClusterExecution !== undefined
          ? records.pruneClusterExecution(item.target)
          : Effect.succeed(0),
      ).pipe(Effect.as({ freed: item.bytes })),
  };
};

export const usageLedgerSweeper: (opts: {
  facts: Effect.Effect<RetentionFacts, never, PlatformServices>;
}) => Sweeper = (opts) => {
  const kind = "usage-events";
  return {
    kind,
    judge: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const facts = yield* opts.facts;
      const candidates: Array<string> = [];
      for (const run of facts.runs) {
        const card = run.task ?? run.id;
        const archived = facts.archived.get(card)?.archived ?? null;
        if (archived !== null && now - archived >= USAGE_EVENTS_KEEP_MS) {
          candidates.push(run.id);
        }
      }
      if (candidates.length === 0) {
        return { remove: [], keep: [] };
      }
      const prunable = yield* RunRecords.use((records) =>
        records.usageEventsPrunable !== undefined
          ? records.usageEventsPrunable(candidates, USAGE_EVENTS_BATCH)
          : Effect.succeed([]),
      );
      return {
        remove: Arr.map(prunable, (one) => ({
          kind,
          target: one.run,
          bytes: one.bytes,
          reason: "archived over 30 days ago; summary totals kept",
        })),
        keep: [],
      };
    }),
    remove: (item) =>
      RunRecords.use((records) =>
        records.pruneUsageEvents !== undefined
          ? records.pruneUsageEvents([item.target])
          : Effect.succeed(0),
      ).pipe(Effect.as({ freed: item.bytes })),
  };
};

export interface RetentionFacts {
  readonly archived: ReadonlyMap<string, Archived>;
  readonly runs: ReadonlyArray<RunFacts>;
}

// WARNING: rows go first; files left by a failure in between are the state sweeper's no-row rule's job.
export const retentionSweeper: (opts: {
  stateDir: string;
  sessions: ReadonlyArray<Herdr>;
  facts: Effect.Effect<RetentionFacts, never, PlatformServices>;
  retire: (
    runs: ReadonlyArray<string>,
    still: StillArchived,
  ) => Effect.Effect<ReadonlyArray<string> | null, never, PlatformServices>;
  kept?: KeptVerdicts;
}) => Sweeper = (opts) => {
  const kind = "task";
  const runsDir = `${opts.stateDir}/runs/`;
  const indexOf = (facts: RetentionFacts) => {
    const pointers = new Map<string, Array<RunFacts>>();
    const point = (id: string, run: RunFacts) => {
      const at = pointers.get(id);
      if (at === undefined) {
        pointers.set(id, [run]);
      } else {
        at.push(run);
      }
    };
    for (const run of facts.runs) {
      if (run.parent !== null) {
        point(run.parent, run);
      }
      for (const value of Rec.values(run.settled.inputs)) {
        if (pipe(value, Str.startsWith(runsDir))) {
          point(pipe(value, Str.slice(runsDir.length), Str.split("/"))[0] ?? "", run);
        }
      }
    }
    return { byCard: Arr.groupBy(facts.runs, (run) => run.task ?? run.id), pointers };
  };
  const filesOf = (ids: ReadonlyArray<string>) =>
    Arr.flatMap(ids, (id) =>
      Arr.map(["runs", "agents", "evidence"], (dir) => `${opts.stateDir}/${dir}/${id}`),
    );

  const openNow = Effect.gen(function* () {
    const terminals = new Set<string>();
    for (const session of opts.sessions) {
      const listed = yield* session.agentList().pipe(Effect.option);
      if (Option.isNone(listed)) {
        return null;
      }
      for (const one of listed.value) {
        terminals.add(one.terminalId);
      }
    }
    return terminals;
  });

  const verdict: (
    card: string,
    facts: RetentionFacts,
    index: ReturnType<typeof indexOf>,
    open: typeof openNow,
  ) => Effect.Effect<
    | { keep: string; terminals?: ReadonlyArray<string> }
    | { remove: string; ids: ReadonlyArray<string>; archived: number }
    | null,
    never,
    PlatformServices | Records
  > = (card, facts, index, open) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const archived = facts.archived.get(card)?.archived ?? null;
      if (archived === null) {
        return null;
      }
      const since = (yield* Clock.currentTimeMillis) - archived;
      const days = Math.floor(since / DAY_MS);
      if (since < RETAIN_MS) {
        return { keep: `archived ${days} day(s) ago` };
      }
      const seen = yield* open;
      if (seen === null) {
        return { keep: "could not ask core what is open" };
      }
      const mine = index.byCard[card] ?? [];
      const ids = Arr.map(mine, (run) => run.id);
      const launched = [...(yield* launchesOf(ids)).values()].flat();
      const alive = Arr.flatMap(launched, ({ terminalId }) =>
        terminalId !== undefined && seen.has(terminalId) ? [terminalId] : [],
      );
      if (alive.length > 0) {
        return { keep: "an agent of it is alive", terminals: alive };
      }
      for (const run of mine) {
        if (
          run.worktree?.created_by_collie === true &&
          (yield* fs.exists(run.worktree.path).pipe(Effect.orElseSucceed(() => true)))
        ) {
          return {
            keep: `a checkout it made is on disk (${run.worktree.path})`,
          };
        }
      }
      const pointing = Option.getOrUndefined(
        Arr.findFirst(
          Arr.flatMap(ids, (id) => index.pointers.get(id) ?? []),
          (run) => (run.task ?? run.id) !== card,
        ),
      );
      if (pointing !== undefined) {
        return { keep: `${pointing.id} still points into it` };
      }
      return { remove: `archived ${days} days ago`, ids, archived };
    });

  return {
    kind,
    judge: Effect.gen(function* () {
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      const facts = yield* opts.facts;
      const open = yield* openNow;
      const openForVerdict = Effect.succeed(open);
      const index = indexOf(facts);
      const kept = opts.kept;
      const now = yield* Clock.currentTimeMillis;
      const firsts: Array<FirstKeep> = [];
      for (const card of facts.archived.keys()) {
        const archived = facts.archived.get(card)?.archived ?? null;
        const stamp =
          kept !== undefined && open !== null && archived !== null && now - archived >= RETAIN_MS
            ? stringifyJson([
                archived,
                Arr.map(index.byCard[card] ?? [], (run) => [
                  run.id,
                  run.state,
                  run.finished,
                  run.worktree?.path ?? null,
                  run.worktree?.created_by_collie ?? false,
                  Arr.map(index.pointers.get(run.id) ?? [], (pointing) => [
                    pointing.id,
                    pointing.task,
                  ]),
                ]),
              ])
            : undefined;
        const known = kept?.tasks.get(card);
        if (
          open !== null &&
          known !== undefined &&
          known.stamp === stamp &&
          kept !== undefined &&
          !lapses(kept, card, known, now) &&
          (known.terminals.length === 0 || Arr.some(known.terminals, (id) => open.has(id)))
        ) {
          keep.push({ kind, target: card, reason: known.reason });
          continue;
        }
        const judged = yield* verdict(card, facts, index, openForVerdict);
        if (kept !== undefined && (stamp === undefined || judged === null || "remove" in judged)) {
          kept.tasks.delete(card);
        }
        if (judged === null) {
          continue;
        }
        if ("keep" in judged) {
          keep.push({ kind, target: card, reason: judged.keep });
          if (kept !== undefined && stamp !== undefined) {
            if (!kept.tasks.has(card)) {
              firsts.push({ key: card, settle: settleIn(kept.tasks, card) });
            }
            kept.tasks.set(card, {
              stamp,
              until: now + kept.limitMs,
              reason: judged.keep,
              terminals: judged.terminals ?? [],
            });
          }
          continue;
        }
        const sizes = yield* sizesOf(filesOf(judged.ids));
        remove.push({
          kind,
          target: card,
          bytes: Arr.reduce(sizes, 0, (sum, one) => sum + one),
          reason: judged.remove,
        });
      }
      if (kept !== undefined) {
        spreadFirstLapses(kept, "tasks", firsts, now);
      }
      return { remove, keep };
    }),
    remove: (item) =>
      Effect.suspend(() =>
        withTaskLock(
          item.target,
          Effect.gen(function* () {
            const facts = yield* opts.facts;
            const judged = yield* verdict(item.target, facts, indexOf(facts), openNow);
            if (judged === null) {
              return {
                kept: "it is Live again",
              };
            }
            if ("keep" in judged) {
              return {
                kept: judged.keep,
              };
            }
            const fs = yield* FileSystem.FileSystem;
            const freed = Arr.reduce(
              yield* sizesOf(filesOf(judged.ids)),
              0,
              (sum, one) => sum + one,
            );
            const gone = yield* opts.retire(judged.ids, {
              card: item.target,
              archived: judged.archived,
            });
            if (gone === null) {
              return {
                kept: "it is Live again",
              };
            }
            yield* forgetDeliveries(gone);
            const markers = Arr.flatMap(gone, (id) =>
              Arr.map(MARKER_KINDS, (one) => `${opts.stateDir}/${one}.${id}`),
            );
            for (const path of [...filesOf(gone), ...markers]) {
              yield* fs
                .remove(path, {
                  recursive: true,
                  force: true,
                })
                .pipe(Effect.ignore);
            }
            if (gone.length < judged.ids.length) {
              return {
                kept: "a Run of it was never accepted by the engine",
              };
            }
            yield* removeTask(item.target).pipe(Effect.ignore);
            yield* CardRows.use((rows) => rows.forget([item.target]));
            return {
              freed,
            };
          }),
        ).pipe(
          Effect.orElseSucceed(() => ({
            kept: "its Task is in use",
          })),
        ),
      ),
  };
};

const DesktopInstalled = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.String,
    hash: Schema.optionalKey(Schema.String),
  }),
);

// WARNING: a tar is kept wherever the running bundle is not known.
export const desktopSweeper: (root: string, state: string, installedPath: string) => Sweeper = (
  root,
  state,
  installedPath,
) => {
  const kind = "desktop";
  const own = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const installed = yield* fs
      .readFileString(installedPath)
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(DesktopInstalled)), Effect.option);
    const returned: DesktopOwn = {
      root,
      state,
      hash: Option.match(installed, {
        onNone: () => null,
        onSome: (one) => one.hash ?? null,
      }),
      version: Option.match(installed, {
        onNone: () => null,
        onSome: (one) => one.version,
      }),
    };
    return returned;
  });
  const verdicts = Effect.flatMap(own, desktopVerdicts).pipe(
    Effect.orElseSucceed(() => ({ remove: [], keep: [], usage: null })),
  );
  return {
    kind,
    judge: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(root).pipe(Effect.orElseSucceed(() => false)))) {
        return { remove: [], keep: [] };
      }
      const found = yield* verdicts;
      const sizes = yield* sizesOf(Arr.map(found.remove, (one) => one.target));
      const remove = Arr.map(found.remove, (one, at) => ({
        kind,
        ...one,
        bytes: sizes[at] ?? 0,
      }));
      if (found.usage !== null) {
        remove.push({
          kind,
          target: found.usage.target,
          bytes: 0,
          reason: `${found.usage.dropped} usage line(s) over 30 days old`,
        });
      }
      return { remove, keep: Arr.map(found.keep, (one) => ({ kind, ...one })) };
    }),
    remove: (item) =>
      Effect.gen(function* () {
        const found = yield* verdicts;
        if (found.usage !== null && found.usage.target === item.target) {
          const before = yield* sizeOf(item.target);
          yield* trimUsage(found.usage);
          return { freed: Math.max(0, before - (yield* sizeOf(item.target))) };
        }
        const now = Option.getOrUndefined(
          Arr.findFirst(found.remove, (one) => one.target === item.target),
        );
        if (now === undefined) {
          return { kept: "Desktop keeps it now" };
        }
        return yield* removeIf(item.target, Effect.succeed({ remove: now.reason }));
      }),
  };
};

const OVER: ReadonlySet<RunFacts["state"]> = new Set(["succeeded", "failed", "stopped", "ended"]);

type Verdict = { readonly keep: string } | { readonly over: string };
const spare: (why: string) => Verdict = (why) => ({ keep: why });
const reap: (why: string) => Verdict = (why) => ({ over: why });

export const agentLeftoversSweeper: (opts: {
  stateDir: string;
  runs: ReadonlyArray<RunFacts>;
  sessions: ReadonlyArray<{
    readonly herdr: Pick<Herdr, "agentList" | "terminalRoot">;
  }>;
  ending?: { grace?: number; tick?: number };
}) => Sweeper = (opts) => {
  const kind = "agent-process";
  const targetOf = (pid: number, mark: AgentMark) => `pid ${pid} of ${mark.agent} of ${mark.run}`;

  const ownMarks = (one: MarkedProcess) => {
    const marks = Arr.filter(one.marks, (mark) => mark.stateDir === opts.stateDir);
    const returned: ReadonlyArray<MarkedProcess> = marks.length === 0 ? [] : [{ ...one, marks }];
    return returned;
  };
  const ours = Effect.map(markedProcesses, Arr.flatMap(ownMarks));

  const verdicts = Effect.gen(function* () {
    const listings = yield* Effect.forEach(opts.sessions, (session) =>
      Effect.option(session.herdr.agentList()).pipe(
        Effect.map((agents) => ({ herdr: session.herdr, agents })),
      ),
    );
    const listed = Arr.every(listings, (one) => Option.isSome(one.agents));
    const open = Arr.flatMap(listings, ({ herdr, agents }) =>
      Arr.map(
        Option.getOrElse(agents, () => []),
        (at) => ({ herdr, at }),
      ),
    );
    const roots = new Map<string, number | null>();
    const rootFor = (found: (typeof open)[number]) =>
      Effect.gen(function* () {
        const known = roots.get(found.at.paneId);
        if (known !== undefined) {
          return known;
        }
        const root = (yield* rootOf(found.herdr, found.at.paneId))?.pid ?? null;
        roots.set(found.at.paneId, root);
        return root;
      });
    const overs = new Map<string, string | null>();
    const overOf = (run: RunFacts) =>
      Effect.gen(function* () {
        const known = overs.get(run.id);
        if (known !== undefined) {
          return known;
        }
        const superseded =
          latest(yield* readDispositions(run.dir).pipe(Effect.orElseSucceed(() => [])))?.kind ===
          "superseded";
        const over = OVER.has(run.state)
          ? `its Run ${run.state}`
          : superseded
            ? "its Run was superseded"
            : null;
        overs.set(run.id, over);
        return over;
      });
    const verdictOf = (pid: number, mark: AgentMark) =>
      Effect.gen(function* () {
        const run = Arr.findFirst(opts.runs, (one) => one.id === mark.run);
        if (Option.isNone(run)) {
          return spare("its Run is not known to this host");
        }
        if (!listed) {
          return spare("core could not say which agents are open");
        }
        const at = Option.getOrUndefined(Arr.findFirst(open, (one) => one.at.name === mark.agent));
        const over = yield* overOf(run.value);
        if (over === null) {
          return at === undefined ? reap("its agent was closed") : spare("its agent is running");
        }
        if (at !== undefined) {
          const root = yield* rootFor(at);
          const inPane =
            root === null
              ? null
              : yield* inPaneOf(root, pid).pipe(Effect.orElseSucceed(() => null));
          if (inPane === null) {
            return spare("its agent's open pane could not be read");
          }
          if (inPane) {
            return spare("it is in its agent's open pane");
          }
        }
        return reap(over);
      });
    return (one: MarkedProcess) =>
      Effect.gen(function* () {
        const judged = yield* Effect.forEach(one.marks, (mark) =>
          Effect.map(verdictOf(one.pid, mark), (verdict) => ({
            mark,
            verdict,
          })),
        );
        const kept = Arr.findFirst(judged, ({ verdict }) => "keep" in verdict);
        return {
          one,
          ...Option.getOrThrow(Option.orElse(kept, () => Arr.head(judged))),
        };
      });
  });

  const eligible = Effect.map(
    verdicts,
    (judgeOne) => (one: MarkedProcess) =>
      Effect.gen(function* () {
        const own = ownMarks(one)[0];
        return own !== undefined && "over" in (yield* judgeOne(own)).verdict;
      }),
  );

  const listed = new Map<string, MarkedProcess>();

  return {
    kind,
    judge: Effect.gen(function* () {
      listed.clear();
      const found = yield* ours;
      const judgeOne = found.length === 0 ? undefined : yield* verdicts;
      const remove: Array<CleanupItem> = [];
      const keeping = new Map<string, { target: string; reason: string; count: number }>();
      for (const each of found) {
        const { one, mark, verdict } = yield* judgeOne!(each);
        if ("keep" in verdict) {
          const target = `${mark.agent} of ${mark.run}`;
          const key = `${target}\n${verdict.keep}`;
          const known = keeping.get(key) ?? {
            target,
            reason: verdict.keep,
            count: 0,
          };
          keeping.set(key, { ...known, count: known.count + 1 });
          continue;
        }
        listed.set(targetOf(one.pid, mark), one);
        remove.push({
          kind,
          target: targetOf(one.pid, mark),
          bytes: 0,
          reason: `${yield* executableOf(one.pid)}; ${verdict.over}`,
        });
      }
      const keep = Arr.map([...keeping.values()], ({ target, reason, count }) => ({
        kind,
        target,
        reason: `${reason}; ${count} process(es)`,
      }));
      return { remove, keep };
    }),
    remove: (item) =>
      Effect.gen(function* () {
        const was = listed.get(item.target);
        const now = was === undefined ? null : yield* markedNow(was);
        const one = now === null ? undefined : ownMarks(now)[0];
        if (one === undefined) {
          return { kept: "already gone" };
        }
        const { verdict } = yield* (yield* verdicts)(one);
        if ("keep" in verdict) {
          return { kept: verdict.keep };
        }
        const end = yield* endLeftover(one, { judging: eligible, ...opts.ending });
        return end === "still running"
          ? { kept: "still running after SIGKILL" }
          : end === "kept"
            ? { kept: "it is no longer a leftover" }
            : { freed: 0 };
      }),
  };
};

export const checksSweeper: (checks: CheckProcessesApi) => Sweeper = (checks) => {
  const kind = "check";
  const collecting = "this host is collecting it";
  const reasonOf = (leftover: Leftover) =>
    Effect.gen(function* () {
      const named = `${leftover.run}'s check ${leftover.name === null ? leftover.id : `"${leftover.name}"`}${leftover.pass === null ? "" : ` (${leftover.pass})`}, pid ${leftover.leader.pid}`;
      if (!(yield* checks.stillRuns(leftover))) {
        return `${named}; already gone`;
      }
      const ran = (yield* Clock.currentTimeMillis) - leftover.started;
      return `${named}, running ${took(ran)}; no host is collecting it`;
    });
  return {
    kind,
    judge: Effect.gen(function* () {
      const remove = yield* Effect.forEach(yield* checks.left, (leftover) =>
        Effect.map(reasonOf(leftover), (reason) => ({
          kind,
          target: leftover.id,
          bytes: 0,
          reason,
        })),
      );
      const keep = Arr.map(yield* checks.collecting, (target) => ({
        kind,
        target,
        reason: collecting,
      }));
      return { remove, keep };
    }),
    remove: (item) =>
      Effect.gen(function* () {
        if ((yield* checks.collecting).includes(item.target)) {
          return { kept: collecting };
        }
        const leftover = Option.getOrUndefined(
          Arr.findFirst(yield* checks.left, (one) => one.id === item.target),
        );
        if (leftover === undefined) {
          return { freed: 0 };
        }
        return (yield* checks.endLeftover(leftover)) === "still running"
          ? { kept: "still running after SIGKILL" }
          : { freed: 0 };
      }),
  };
};

export const REGISTERED_AGENT_GRACE_MS = 60 * 60_000;

export const registeredAgentsSweeper: (opts: {
  runs: ReadonlyArray<RunFacts>;
  sessions: ReadonlyArray<Pick<Herdr, "agentList">>;
  archived?: ReadonlyMap<string, Archived>;
  graceMs?: number;
}) => Sweeper = (opts) => {
  const kind = "registered-agent";
  const graceMs = opts.graceMs ?? REGISTERED_AGENT_GRACE_MS;
  const runById = new Map(Arr.map(opts.runs, (run) => [run.id, run]));
  const targetOf = (entry: AgentEntry) => `${entry.runId}:${entry.agent}:${entry.paneId}`;

  const listAlive = Effect.gen(function* () {
    const listedAt = yield* Clock.currentTimeMillis;
    const agents: Array<AgentInfo> = [];
    for (const session of opts.sessions) {
      const listed = yield* session.agentList().pipe(Effect.option);
      if (Option.isNone(listed)) {
        return { alive: null, listedAt };
      }
      agents.push(...listed.value);
    }
    return { alive: agents, listedAt };
  });

  const verdictOf = (
    entry: AgentEntry,
    alive: ReadonlyArray<AgentInfo> | null,
    listedAt: number,
    now: number,
  ) => {
    const run = runById.get(entry.runId);
    if (run === undefined) {
      const returned: { remove: string } | { keep: string } = {
        remove: "its Run no longer exists",
      };
      return returned;
    }
    const isArchived = opts.archived?.get(run.task ?? run.id)?.archived != null;
    if (!settled(run) && !isArchived) {
      const returned: { remove: string } | { keep: string } = {
        keep: "its Run is still active",
      };
      return returned;
    }
    if (entry.incarnation?.backend !== "core") {
      const returned: { remove: string } | { keep: string } = {
        remove: isArchived
          ? "registered on Herdr 1 for an archived Run"
          : "registered on Herdr 1 for a settled Run",
      };
      return returned;
    }
    if (alive === null) {
      const returned: { remove: string } | { keep: string } = {
        keep: "could not ask core what is live",
      };
      return returned;
    }
    if (liveEntries([entry], alive).length > 0) {
      const returned: { remove: string } | { keep: string } = {
        keep: "its agent is still live in core",
      };
      return returned;
    }
    const atMs = epochMs(entry.at);
    if (atMs >= listedAt) {
      const returned: { remove: string } | { keep: string } = {
        keep: "registered after core was listed",
      };
      return returned;
    }
    const finishedMs = run.finished === null ? 0 : epochMs(run.finished);
    const referenceMs = Math.max(atMs, finishedMs);
    if (now - referenceMs < graceMs) {
      const returned: { remove: string } | { keep: string } = {
        keep: "within dead-agent grace period",
      };
      return returned;
    }
    const returned: { remove: string } | { keep: string } = {
      remove: "its Run settled and core no longer lists its agent",
    };
    return returned;
  };

  let snapshot: {
    readonly byTarget: ReadonlyMap<string, AgentEntry>;
    readonly alive: ReadonlyArray<AgentInfo> | null;
    readonly listedAt: number;
  } | null = null;

  const removeMany = (items: ReadonlyArray<CleanupItem>) =>
    Effect.gen(function* () {
      const current = snapshot;
      snapshot = null;
      const byTarget =
        current !== null
          ? current.byTarget
          : new Map(Arr.map(yield* everyRegistered, (entry) => [targetOf(entry), entry] as const));
      const listing = current !== null ? current : yield* listAlive;
      const now = yield* Clock.currentTimeMillis;

      const outcomes: Array<{ freed: number } | { kept: string }> = [];
      const toDelete: Array<{
        readonly index: number;
        readonly agent: string;
        readonly runId: string;
        readonly paneId: string;
      }> = [];

      for (const item of items) {
        const entry = byTarget.get(item.target);
        if (entry === undefined) {
          outcomes.push({ kept: "already gone" });
          continue;
        }
        const verdict = verdictOf(entry, listing.alive, listing.listedAt, now);
        if ("keep" in verdict) {
          outcomes.push({ kept: verdict.keep });
          continue;
        }
        const index = outcomes.length;
        outcomes.push({ freed: 0 });
        toDelete.push({ index, agent: entry.agent, runId: entry.runId, paneId: entry.paneId });
      }

      if (toDelete.length > 0) {
        const removed = yield* removeRegistered(
          Arr.map(toDelete, ({ agent, runId, paneId }) => ({ agent, runId, paneId })),
        );
        if (removed === 0) {
          for (const one of toDelete) {
            outcomes[one.index] = { kept: "already gone" };
          }
        }
      }
      return outcomes;
    });

  return {
    kind,
    judge: Effect.gen(function* () {
      const entries = yield* everyRegistered;
      const { alive, listedAt } = yield* listAlive;
      const now = yield* Clock.currentTimeMillis;
      snapshot = {
        byTarget: new Map(Arr.map(entries, (entry) => [targetOf(entry), entry] as const)),
        alive,
        listedAt,
      };
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      for (const entry of entries) {
        const verdict = verdictOf(entry, alive, listedAt, now);
        const target = targetOf(entry);
        if ("remove" in verdict) {
          remove.push({ kind, target, bytes: 0, reason: verdict.remove });
        } else {
          keep.push({ kind, target, reason: verdict.keep });
        }
      }
      return { remove, keep };
    }),
    remove: (item) =>
      Effect.map(removeMany([item]), (outcomes) => outcomes[0] ?? { kept: "already gone" }),
    removeBatch: removeMany,
  };
};

const WORKTREE_ARCHIVE_KEEP_MS = 30 * DAY_MS;
const ArchiveManifestTimestamp = Schema.fromJsonString(
  Schema.Struct({ archived_at: Schema.String }),
);
const decodeArchiveTimestamp = Schema.decodeUnknownOption(ArchiveManifestTimestamp);

export const worktreeArchivesSweeper: (stateDir: string, keepMs?: number) => Sweeper = (
  stateDir,
  keepMs = WORKTREE_ARCHIVE_KEEP_MS,
) => {
  const kind = "worktree-archive";
  const root = `${stateDir}/${WORKTREE_ARCHIVES_DIR}`;

  const archivedAtOf = (dir: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const manifest = yield* fs.readFileString(`${dir}/manifest.json`).pipe(Effect.option);
      if (Option.isSome(manifest)) {
        const parsed = decodeArchiveTimestamp(manifest.value);
        if (Option.isSome(parsed)) {
          const ts = epochMs(parsed.value.archived_at);
          if (Number.isFinite(ts) && ts > 0) {
            return ts;
          }
        }
      }
      const stat = yield* fs.stat(dir).pipe(Effect.option);
      return Option.isSome(stat) && Option.isSome(stat.value.mtime)
        ? stat.value.mtime.value.getTime()
        : null;
    });

  return {
    kind,
    judge: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const entries = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
      const now = yield* Clock.currentTimeMillis;
      const remove: Array<CleanupItem> = [];
      const keep: Array<CleanupKept> = [];
      for (const name of entries) {
        const target = `${root}/${name}`;
        const info = yield* fs.stat(target).pipe(Effect.option);
        if (Option.isNone(info) || info.value.type !== "Directory") {
          continue;
        }
        const at = yield* archivedAtOf(target);
        if (at === null) {
          keep.push({ kind, target, reason: "could not read archive timestamp" });
          continue;
        }
        const ageMs = now - at;
        const days = Math.max(0, Math.floor(ageMs / DAY_MS));
        if (ageMs < keepMs) {
          keep.push({ kind, target, reason: `archived ${days} day(s) ago` });
          continue;
        }
        remove.push({
          kind,
          target,
          bytes: yield* sizeOf(target),
          reason: `recovery archive expired (${days}d old)`,
        });
      }
      return { remove, keep };
    }),
    remove: (item) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        if (!(yield* fs.exists(item.target).pipe(Effect.orElseSucceed(() => false)))) {
          return { kept: "already gone" };
        }
        const at = yield* archivedAtOf(item.target);
        const now = yield* Clock.currentTimeMillis;
        if (at === null) {
          return { kept: "could not read archive timestamp" };
        }
        if (now - at < keepMs) {
          const days = Math.max(0, Math.floor((now - at) / DAY_MS));
          return { kept: `archived ${days} day(s) ago` };
        }
        const bytes = yield* sizeOf(item.target);
        yield* fs.remove(item.target, { recursive: true, force: true }).pipe(Effect.ignore);
        return (yield* fs.exists(item.target).pipe(Effect.orElseSucceed(() => true)))
          ? { kept: "could not remove archive directory" }
          : { freed: bytes };
      }),
  };
};
