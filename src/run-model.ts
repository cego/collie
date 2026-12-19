import * as Arr from "effect/Array";
import * as Str from "effect/String";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Predicate,
  PubSub,
  Result,
  Schema,
  Stream,
  flow,
  pipe,
} from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as PlatformError from "effect/PlatformError";
import type * as SqlClient from "effect/sql/SqlClient";
import type { TaskView } from "./board-model";
import type { PlanCache } from "./views";
import type { RunFacts } from "./runs";
import {
  FactWrites,
  HeldRecords,
  StoreWrites,
  TaskWrites,
  dataVersion,
  named,
} from "./store-writes";
import type { HeldRecordsApi, Moved, RecordTopic } from "./store-writes";
import { workSourceOf } from "./strategies";

const OWN_DIR = /^(?:runs|agents|evidence)\/([^/]*)/;
const UNREAD = /^(generations|compaction-locks)(?:\/|$)/;
// WARNING: NUL cannot appear in a path, so this key never collides with one.
const RECURSIVE = "\0recursive";

const fingerprint = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

interface Indexes {
  readonly byTask: Map<string, Set<string>>;
  readonly byParent: Map<string, Set<string>>;
  readonly byRequester: Map<string, Set<string>>;
  readonly byPlan: Map<string, Set<string>>;
  readonly byBranch: Map<string, Set<string>>;
}

const keysOf = (run: RunFacts) => {
  const work = workSourceOf(run.settled);
  return {
    byTask: run.task,
    byParent: run.parent,
    byRequester: run.requestedBy?.run ?? null,
    byPlan: work?.kind === "plan-dir" ? work.value : null,
    byBranch: run.branch,
  };
};

// WARNING: keep a failure as its reason's data, not an Error: a held Error slows every heap collection.
const kept = <A>(
  capacity: number,
  lookup: (key: string) => Effect.Effect<A, PlatformError.PlatformError>,
) => {
  type Read =
    | { readonly value: A }
    | { readonly failed: Parameters<typeof PlatformError.systemError>[0] };
  const reads = new Map<string, Read>();
  return (key: string) =>
    Effect.suspend(() => {
      const hit = reads.get(key);
      if (hit !== undefined) {
        return "value" in hit
          ? Effect.succeed(hit.value)
          : Effect.fail(PlatformError.systemError(hit.failed));
      }
      const keep = (read: Read) =>
        Effect.sync(() => {
          if (reads.size >= capacity) {
            reads.delete(reads.keys().next().value!);
          }
          reads.set(key, read);
        });
      return lookup(key).pipe(
        Effect.tap((value) => keep({ value })),
        Effect.tapError(({ reason }) =>
          reason._tag === "BadArgument"
            ? Effect.void
            : keep({
                failed: {
                  _tag: reason._tag,
                  module: reason.module,
                  method: reason.method,
                  description: reason.description,
                  syscall: reason.syscall,
                  pathOrDescriptor: reason.pathOrDescriptor,
                },
              }),
        ),
      );
    });
};

// WARNING: both models draw revisions from one shared counter, and each is told what the other moved.
export interface ModelLink {
  readonly counter: Int32Array;
  readonly epoch: string;
  readonly touched: (run: string, seq: number, facts: boolean, topic?: RecordTopic) => void;
  readonly invalidated: (path: string) => void;
  readonly disabled: () => void;
  // WARNING: the writer's data_version moves only on another connection's commit, so a reader compares it instead of its own.
  readonly published?: (version: number) => void;
  readonly writerVersion?: () => number;
}

export const STRAYS_KEPT = 1024;

export const makeRunModel = Effect.fn("RunModel.make")(function* (
  dir: string,
  installation: string,
  link?: ModelLink,
) {
  const fs = yield* FileSystem.FileSystem;
  const epoch =
    link?.epoch ?? `${installation}.${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`;
  let seq = 0;
  const next = () => (link === undefined ? ++seq : Atomics.add(link.counter, 0, 1) + 1);
  let enabled = true;
  // WARNING: bumped by every invalidation, so a read it overtook is read again.
  let generation = 0;
  const revisions = new Map<string, number>();
  const wildcardRevisions = new Map<string, number>();
  const topicRevisions = new Map<string, Map<RecordTopic, number>>();
  const topicAt = (run: string, topic: RecordTopic | undefined) => {
    if (topic === undefined || topic === "all") {
      return revisions.get(run) ?? 0;
    }
    return Math.max(wildcardRevisions.get(run) ?? 0, topicRevisions.get(run)?.get(topic) ?? 0);
  };
  const bumpTopic = (run: string, at: number, topic: RecordTopic) => {
    if (topic === "all") {
      if (at > (wildcardRevisions.get(run) ?? 0)) {
        wildcardRevisions.set(run, at);
      }
      return;
    }
    const perRun = topicRevisions.get(run);
    if (perRun === undefined) {
      topicRevisions.set(run, new Map([[topic, at]]));
    } else if (at > (perRun.get(topic) ?? 0)) {
      perRun.set(topic, at);
    }
  };
  const facts = new Map<string, { readonly text: string; readonly revision: number }>();
  const cards = new Map<
    string,
    { readonly text: string; readonly seq: number; readonly from: TaskView; readonly to: TaskView }
  >();
  const indexes: Indexes = {
    byTask: new Map(),
    byParent: new Map(),
    byRequester: new Map(),
    byPlan: new Map(),
    byBranch: new Map(),
  };
  const keys = new Map<string, ReturnType<typeof keysOf>>();
  const factual = new Map<string, number>();
  // WARNING: a Run not held keeps its finishes and revision until STRAYS_KEPT Runs moved after it, so a Live Run leaving moves no History record.
  const strays = new Map<string, Map<string, number>>();
  const stray = (run: string) => {
    const steps = strays.get(run) ?? new Map<string, number>();
    strays.delete(run);
    strays.set(run, steps);
    if (strays.size > STRAYS_KEPT) {
      const [oldest] = strays.keys();
      strays.delete(oldest!);
      if (!holds(oldest!)) {
        revisions.delete(oldest!);
        wildcardRevisions.delete(oldest!);
        topicRevisions.delete(oldest!);
        factual.delete(oldest!);
      }
    }
    return steps;
  };
  let moved = { all: true, names: new Set<string>() };
  const touch = (
    run: string,
    facts = false,
    into: Set<string> = moved.names,
    topic: RecordTopic = "all",
  ) => {
    into.add(named.run(run));
    const at = next();
    revisions.set(run, at);
    if (!holds(run)) {
      stray(run);
    }
    if (facts) {
      factual.set(run, at);
      bumpTopic(run, at, topic);
    }
    link?.touched(run, at, facts, topic);
    return at;
  };
  const touchFacts = (run: string) => touch(run, true);
  const changes = yield* PubSub.sliding<void>(1);
  const wrote = (runs: ReadonlyArray<string>, topic: RecordTopic = "all") => {
    for (const run of runs) {
      touch(run, true, moved.names, topic);
    }
    PubSub.publishUnsafe(changes, undefined);
  };
  // WARNING: a Task's records are its Runs' as much as its own rows, so both are invalidated.
  const wroteTasks = (tasks: ReadonlyArray<string>) => {
    for (const task of tasks) {
      moved.names.add(named.task(task));
      for (const run of indexes.byTask.get(task) ?? []) {
        touchFacts(run);
      }
    }
    PubSub.publishUnsafe(changes, undefined);
  };
  const wroteFacts = (names: ReadonlyArray<string>) => {
    for (const name of names) {
      moved.names.add(name);
    }
    PubSub.publishUnsafe(changes, undefined);
  };
  const takeMoved = () => {
    const taken: Moved = moved;
    moved = { all: false, names: new Set<string>() };
    return taken;
  };
  const putBack = (taken: Moved) => {
    moved.all ||= taken.all;
    for (const name of taken.names) {
      moved.names.add(name);
    }
  };
  const heard = (run: string, at: number, facts: boolean, topic: RecordTopic = "all") => {
    moved.names.add(named.run(run));
    if (!holds(run)) {
      stray(run);
    }
    if (at > (revisions.get(run) ?? 0)) {
      revisions.set(run, at);
    }
    if (facts) {
      if (at > (factual.get(run) ?? 0)) {
        factual.set(run, at);
      }
      bumpTopic(run, at, topic);
    }
  };

  const underDir = Str.startsWith(`${dir}/`);
  const below = Str.slice(dir.length + 1);
  const groupOf = (path: string) => {
    if (!underDir(path)) {
      return null;
    }
    const rest = below(path);
    const own = OWN_DIR.exec(rest);
    if (own !== null) {
      return `run/${own[1]}`;
    }
    const unread = UNREAD.exec(rest);
    return unread !== null ? unread[1]! : "shared";
  };
  const groups = new Map<string, ReturnType<typeof readsOf>>();
  const keptRecords: Array<Map<string, unknown>> = [];
  // WARNING: a read in flight while its Run's records are dropped must not keep what it read.
  let dropped = 0;
  let cleared = 0;
  const inFlight = new Map<string, number>();
  const fences = new Map<string, number>();
  const dropKept = (runs: Iterable<string> | null) => {
    if (runs === null) {
      cleared = ++dropped;
    }
    for (const run of runs ?? []) {
      if (inFlight.has(run)) {
        fences.set(run, ++dropped);
      }
    }
    for (const byRun of keptRecords) {
      if (runs === null) {
        byRun.clear();
      } else {
        for (const run of runs) {
          byRun.delete(run);
        }
      }
    }
  };
  const readingFrom = (run: string) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        inFlight.set(run, (inFlight.get(run) ?? 0) + 1);
        return dropped;
      }),
      () =>
        Effect.sync(() => {
          const left = (inFlight.get(run) ?? 1) - 1;
          if (left === 0) {
            inFlight.delete(run);
            fences.delete(run);
          } else {
            inFlight.set(run, left);
          }
        }),
    );
  let live: Set<string> | null = null;
  const holds = (run: string) => live === null || live.has(run);
  const readsOf = (group: string) => {
    // WARNING: the shared group holds a file per Task, so it needs the larger bound.
    const capacity = group === "shared" ? 65_536 : 1024;
    const memo = <A>(lookup: (key: string) => Effect.Effect<A, PlatformError.PlatformError>) =>
      kept(capacity, lookup);
    return {
      text: memo(fs.readFileString),
      names: memo((key: string) =>
        Str.endsWith(RECURSIVE)(key)
          ? fs.readDirectory(Str.slice(0, -RECURSIVE.length)(key), { recursive: true })
          : fs.readDirectory(key),
      ),
      exists: memo(fs.exists),
      stat: memo(fs.stat),
    };
  };
  const groupReads = (group: string) => {
    const found = groups.get(group);
    if (found !== undefined) {
      return found;
    }
    const made = readsOf(group);
    groups.set(group, made);
    return made;
  };
  const drop = (path: string, moving: (run: string) => void, shared: () => void) => {
    const group = path === dir ? "shared" : groupOf(path);
    if (group === null) {
      return;
    }
    generation++;
    const inside = below(path);
    if (path === dir || inside === "runs" || inside === "agents" || inside === "evidence") {
      groups.clear();
      for (const run of revisions.keys()) {
        moving(run);
      }
      shared();
      return;
    }
    groups.delete(group);
    // WARNING: no card reads these: a generation is read only by the Runs that load it, which name themselves.
    if (UNREAD.test(Str.slice(dir.length + 1)(path))) {
      return;
    }
    if (group === "shared") {
      shared();
      return;
    }
    moving(Str.slice(4)(group));
    // WARNING: a Run's directory or control file coming or going changes the listing above it.
    if (Str.split(inside, "/").length <= 2) {
      groups.delete("shared");
    }
  };
  const invalidate = (path: string, owners?: ReadonlyArray<string>) =>
    Effect.sync(() => {
      link?.invalidated(path);
      drop(path, touchFacts, () => {
        if (owners === undefined) {
          moved.all = true;
        } else {
          Arr.forEach(owners, touchFacts);
        }
      });
      PubSub.publishUnsafe(changes, undefined);
    });
  const forget = (path: string) =>
    Effect.sync(() =>
      drop(
        path,
        () => {},
        () => {
          moved.all = true;
        },
      ),
    );
  const disable = Effect.sync(() => {
    link?.disabled();
    enabled = false;
    generation++;
    groups.clear();
    dropKept(null);
  });
  const read = <A, E>(
    path: string,
    direct: Effect.Effect<A, E>,
    cached: (group: ReturnType<typeof readsOf>) => Effect.Effect<A, E>,
  ) => {
    const attempt: () => Effect.Effect<A, E> = () => {
      const group = groupOf(path);
      if (!enabled || group === null || (group !== "shared" && !holds(Str.slice(4)(group)))) {
        return direct;
      }
      const before = generation;
      return Effect.flatMap(Effect.exit(cached(groupReads(group))), (exit) =>
        before === generation ? exit : Effect.suspend(attempt),
      );
    };
    return Effect.suspend(attempt);
  };
  const changed = <A, E, R>(effect: Effect.Effect<A, E, R>, ...paths: ReadonlyArray<string>) => {
    const forget = Effect.forEach(paths, (path) => invalidate(path), { discard: true });
    return forget.pipe(Effect.andThen(effect), Effect.ensuring(forget));
  };
  const writing: FileSystem.FileSystem = {
    ...fs,
    writeFileString: (path, text, options) =>
      changed(fs.writeFileString(path, text, options), path),
    writeFile: (path, bytes, options) => changed(fs.writeFile(path, bytes, options), path),
    makeDirectory: (path, options) => changed(fs.makeDirectory(path, options), path),
    remove: (path, options) => changed(fs.remove(path, options), path),
    rename: (from, to) => changed(fs.rename(from, to), from, to),
    copy: (from, to, options) => changed(fs.copy(from, to, options), to),
    copyFile: (from, to) => changed(fs.copyFile(from, to), to),
    link: (from, to) => changed(fs.link(from, to), to),
    symlink: (from, to) => changed(fs.symlink(from, to), to),
    truncate: (path, length) => changed(fs.truncate(path, length), path),
    utimes: (path, atime, mtime) => changed(fs.utimes(path, atime, mtime), path),
    chmod: (path, mode) => changed(fs.chmod(path, mode), path),
    chown: (path, uid, gid) => changed(fs.chown(path, uid, gid), path),
    open: (path, options) =>
      options?.flag === undefined || options.flag === "r"
        ? fs.open(path, options)
        : disable.pipe(Effect.andThen(fs.open(path, options))),
  };
  const sharedRead = new Set<string>();
  const sharedListed = new Set<string>();
  const sharedTrees = new Set<string>();
  const noted = (path: string, into: Set<string>) => {
    if (groupOf(path) === "shared") {
      into.add(path);
    }
  };
  const wasRead = (path: string) => {
    if (!enabled || groupOf(path) !== "shared") {
      return true;
    }
    const parent = pipe(path, Str.split("/"), Arr.dropRight(1), Arr.join("/"));
    return (
      sharedRead.has(path) ||
      sharedRead.has(parent) ||
      sharedListed.has(parent) ||
      Arr.some([...sharedTrees], (tree) => Str.startsWith(`${tree}/`)(path))
    );
  };
  const reading: FileSystem.FileSystem = {
    ...writing,
    readFileString: (path, encoding) => {
      noted(path, sharedRead);
      return encoding === undefined
        ? read(path, fs.readFileString(path), (group) => group.text(path))
        : fs.readFileString(path, encoding);
    },
    readDirectory: (path, options) => {
      const recursive = options?.recursive === true;
      noted(path, recursive ? sharedTrees : sharedListed);
      const key = recursive ? `${path}${RECURSIVE}` : path;
      return read(path, fs.readDirectory(path, options), (group) => group.names(key));
    },
    exists: (path) => {
      noted(path, sharedRead);
      return read(path, fs.exists(path), (group) => group.exists(path));
    },
    stat: (path) => {
      noted(path, sharedRead);
      return read(path, fs.stat(path), (group) => group.stat(path));
    },
  };

  const index = (run: string, next: ReturnType<typeof keysOf> | undefined) => {
    const before = keys.get(run);
    for (const name of ["byTask", "byParent", "byRequester", "byPlan", "byBranch"] as const) {
      const was = before?.[name] ?? null;
      const now = next?.[name] ?? null;
      if (was === now) {
        continue;
      }
      if (was !== null) {
        const under = indexes[name].get(was);
        under?.delete(run);
        if (under?.size === 0) {
          indexes[name].delete(was);
        }
      }
      if (now !== null) {
        indexes[name].set(now, (indexes[name].get(now) ?? new Set()).add(run));
      }
    }
    if (next === undefined) {
      keys.delete(run);
    } else {
      keys.set(run, next);
    }
  };

  const last = new Map<string, RunFacts>();
  let listed: ReadonlyArray<RunFacts> | null = null;
  let order: ReadonlyArray<string> | null = null;
  const seen = (run: RunFacts, into?: Set<string>) => {
    if (last.get(run.id) === run) {
      return;
    }
    if (!last.has(run.id)) {
      order = null;
    }
    last.set(run.id, run);
    listed = null;
    const text = fingerprint(run);
    if (facts.get(run.id)?.text !== text) {
      facts.set(run.id, { text, revision: touch(run.id, false, into) });
    }
    index(run.id, keysOf(run));
  };
  const mirror = (runs: ReadonlyArray<RunFacts>) => {
    for (const run of runs) {
      index(run.id, keysOf(run));
    }
  };
  const gone = (runs: ReadonlyArray<string>) => {
    for (const run of runs) {
      revisions.delete(run);
      wildcardRevisions.delete(run);
      topicRevisions.delete(run);
      factual.delete(run);
      index(run, undefined);
    }
    dropKept(runs);
  };
  const note = (runs: ReadonlyArray<RunFacts>) =>
    Effect.sync(() => Arr.forEach(runs, (run) => holds(run.id) && seen(run)));
  const leave = (run: string) => {
    facts.delete(run);
    dropKept([run]);
    hashes.delete(run);
    last.delete(run);
    listed = null;
    order = null;
    revisions.delete(run);
    wildcardRevisions.delete(run);
    topicRevisions.delete(run);
    factual.delete(run);
    index(run, undefined);
  };

  const hold = (present: ReadonlySet<string>) => {
    const left = Arr.filter(
      [...new Set([...inFlight.keys(), ...Arr.flatMap(keptRecords, (byRun) => [...byRun.keys()])])],
      (run) => holds(run) && !present.has(run),
    );
    live = new Set(present);
    for (const group of groups.keys()) {
      if (Str.startsWith("run/")(group) && !present.has(Str.slice(4)(group))) {
        groups.delete(group);
      }
    }
    for (const [key, record] of records) {
      if (!present.has(record.run)) {
        records.delete(key);
      }
    }
    if (left.length > 0) {
      dropKept(left);
    }
    for (const [task, card] of cards) {
      if (!Arr.some(card.from.runs, (run) => present.has(run))) {
        cards.delete(task);
      }
    }
    for (const key of finishes.keys()) {
      if (!present.has(pipe(key, Str.split("\0"), Arr.headNonEmpty))) {
        finishes.delete(key);
      }
    }
    for (const key of plans.keys()) {
      if (!present.has(pipe(key, Str.split(":"), Arr.dropRight(1), Arr.join(":")))) {
        plans.delete(key);
      }
    }
  };

  const held = (joined: ReadonlyArray<string>, left: ReadonlyArray<string>) => {
    const present = new Set(live);
    for (const run of joined) {
      present.add(run);
    }
    for (const run of left) {
      present.delete(run);
    }
    if (left.length > 0) {
      hold(present);
    } else {
      live = present;
    }
  };

  const observe = (runs: ReadonlyArray<RunFacts>, into?: Set<string>) =>
    Effect.sync(() => {
      Arr.forEach(runs, (run) => seen(run, into));
      const present = new Set(Arr.map(runs, (run) => run.id));
      hold(present);
      for (const run of facts.keys()) {
        if (!present.has(run)) {
          leave(run);
        }
      }
    });

  const observeNamed = (
    asked: ReadonlyArray<string>,
    read: ReadonlyArray<RunFacts>,
    into: Set<string>,
  ) =>
    Effect.sync(() => {
      const found = new Set(Arr.map(read, (run) => run.id));
      for (const run of read) {
        live?.add(run.id);
        seen(run, into);
      }
      const left = Arr.filter(asked, (run) => !found.has(run) && last.has(run));
      for (const run of left) {
        live?.delete(run);
        leave(run);
      }
      if (left.length > 0 && live !== null) {
        hold(live);
      }
    });

  const planned = (run: string) => {
    const plan = keys.get(run)?.byPlan ?? `${dir}/runs/${run}/plan`;
    const owner = /^runs\/([^/]+)\/plan$/.exec(Str.slice(dir.length + 1)(plan))?.[1];
    return [...(indexes.byPlan.get(plan) ?? []), ...(owner === undefined ? [] : [owner])];
  };

  // WARNING: unwatched, nothing says what moved, so every read is a revision no reader has seen.
  const revision = (run: string) => ({
    epoch,
    seq: enabled ? (revisions.get(run) ?? 0) : next(),
  });
  const factsAt = (run: string) => (enabled ? (factual.get(run) ?? 0) : next());
  const highest = (runs: ReadonlyArray<string>) =>
    enabled ? Math.max(0, ...Arr.map(runs, (run) => revisions.get(run) ?? 0)) : next();
  const latest = () =>
    enabled ? (link === undefined ? seq : Atomics.load(link.counter, 0)) : next();
  const inputsAt = (runs: ReadonlyArray<string>) =>
    enabled
      ? Math.max(
          0,
          ...Arr.map(runs, (run) => Math.max(factual.get(run) ?? 0, facts.get(run)?.revision ?? 0)),
        )
      : next();

  const hashes = new Map<string, { readonly text: string; readonly hash: string }>();
  // WARNING: by content, not revision, so a later host can compare.
  const content = (runs: ReadonlyArray<string>) =>
    Arr.join(
      Arr.map(runs, (run) => {
        const text = facts.get(run)?.text;
        if (text === undefined) {
          return "";
        }
        const known = hashes.get(run);
        if (known?.text === text) {
          return known.hash;
        }
        const hash = Bun.hash(text).toString(36);
        hashes.set(run, { text, hash });
        return hash;
      }),
      ",",
    );

  const records = new Map<
    string,
    { readonly run: string; readonly text: string; readonly seq: number }
  >();
  // WARNING: a record that moved while none of its Runs did moves its own Run, as an agent's or merge request's does.
  const stampRecord = (key: string, run: string, runs: ReadonlyArray<string>, text: string) => {
    if (!holds(run)) {
      return { epoch, seq: highest([run, ...runs]) };
    }
    const was = records.get(key);
    if (was !== undefined && was.text !== text && highest([run, ...runs]) === was.seq) {
      touch(run);
    }
    const seq = highest([run, ...runs]);
    records.set(key, { run, text, seq });
    return { epoch, seq };
  };

  const stamp = (views: ReadonlyArray<TaskView>) =>
    Arr.map(views, (view) => {
      const was = cards.get(view.id);
      if (was?.from === view && highest(view.runs) === was.seq) {
        return was.to;
      }
      const { revision: _, ...card } = view;
      const text = fingerprint(card);
      if (was !== undefined && was.text !== text && highest(view.runs) === was.seq) {
        touch(view.run);
      }
      const at = highest(view.runs);
      const to = { ...card, revision: { epoch, seq: at } };
      cards.set(view.id, { text, seq: at, from: view, to });
      return to;
    });

  const finishes = new Map<string, number>();
  // WARNING: a first finish seen moves its Run, since a write lands before its revision is heard; a record showing the Step unfinished is then older than the finish.
  // WARNING: kept for a Run not held too: a record can show a finish before either model holds its Run, and a finish first seen later would make that record stale.
  const finishedAt = (run: string, step: string, seq?: number) => {
    const key = `${run}\0${step}`;
    const was = finishes.get(key) ?? strays.get(run)?.get(step);
    if (was !== undefined) {
      return was;
    }
    const at = seq ?? touch(run);
    if (holds(run)) {
      finishes.set(key, at);
    } else {
      stray(run).set(step, at);
    }
    return at;
  };
  const plans = new Map<string, Parameters<PlanCache["set"]>[1]>();
  // WARNING: a render that began while its Run was Live may finish after the Run left.
  const plansOf = (run: string) => {
    const held: PlanCache | undefined = holds(run)
      ? {
          get: (key) => (holds(run) ? plans.get(key) : undefined),
          set: (key, entry) => {
            if (holds(run)) {
              plans.set(key, entry);
            }
          },
        }
      : undefined;
    return held;
  };
  const batchedVersions = new WeakMap<SqlClient.SqlClient, { depth: number; version: number }>();
  const heldRecords: HeldRecordsApi = {
    keeps: (run) => enabled && holds(run),
    kept: <A>(sql?: SqlClient.SqlClient, topic?: RecordTopic | ((key: string) => RecordTopic)) => {
      const byRun = new Map<string, Map<string, { readonly at: number; readonly value: A }>>();
      keptRecords.push(byRun);
      // WARNING: every answer kept through this one drops when the version moves: the writer's published one when linked, else this connection's.
      let version = Number.NaN;
      const writerVersion = link?.writerVersion;
      const versionNow =
        writerVersion !== undefined
          ? Effect.sync(writerVersion)
          : sql === undefined
            ? Effect.succeed(0)
            : dataVersion(sql, link?.published).pipe(Effect.orDie);
      const resolveTopic = (key: string) => (Predicate.isFunction(topic) ? topic(key) : topic);
      const extend = (
        run: string,
        key: string,
        read: (previous: Option.Option<A>) => Effect.Effect<A>,
      ) =>
        Effect.suspend(() => {
          if (!heldRecords.keeps(run)) {
            return read(Option.none());
          }
          const resolvedTopic = resolveTopic(key);
          const check = (now: number) => {
            if (now !== version) {
              byRun.clear();
              version = now;
            }
            const at = topicAt(run, resolvedTopic);
            const hit = byRun.get(run)?.get(key);
            if (hit?.at === at) {
              return Effect.succeed(hit.value);
            }
            const wild = wildcardRevisions.get(run) ?? 0;
            const prev =
              hit !== undefined &&
              resolvedTopic !== undefined &&
              resolvedTopic !== "all" &&
              wild <= hit.at
                ? Option.some(hit.value)
                : Option.none<A>();
            return Effect.scoped(
              Effect.flatMap(readingFrom(run), (since) =>
                Effect.tap(read(prev), (value) =>
                  Effect.sync(() => {
                    if (
                      heldRecords.keeps(run) &&
                      version === now &&
                      cleared <= since &&
                      (fences.get(run) ?? 0) <= since &&
                      topicAt(run, resolvedTopic) === at
                    ) {
                      byRun.set(run, (byRun.get(run) ?? new Map()).set(key, { at, value }));
                    }
                  }),
                ),
              ),
            );
          };
          if (writerVersion !== undefined) {
            return check(writerVersion());
          }
          if (sql === undefined) {
            return check(0);
          }
          const active = batchedVersions.get(sql);
          if (active !== undefined) {
            return check(active.version);
          }
          return Effect.flatMap(versionNow, check);
        });
      const lookup = (run: string, key: string, read: Effect.Effect<A>) =>
        extend(run, key, () => read);
      const peek = (run: string, key: string) =>
        Effect.suspend(() => {
          if (!heldRecords.keeps(run)) {
            return Effect.succeed(Option.none<A>());
          }
          const resolvedTopic = resolveTopic(key);
          const check = (now: number) => {
            if (now !== version) {
              byRun.clear();
              version = now;
            }
            const at = topicAt(run, resolvedTopic);
            const hit = byRun.get(run)?.get(key);
            return Effect.succeed(hit?.at === at ? Option.some(hit.value) : Option.none<A>());
          };
          if (writerVersion !== undefined) {
            return check(writerVersion());
          }
          if (sql === undefined) {
            return check(0);
          }
          const active = batchedVersions.get(sql);
          if (active !== undefined) {
            return check(active.version);
          }
          return Effect.flatMap(versionNow, check);
        });
      const extendMany = (
        runs: ReadonlyArray<string>,
        key: string,
        read: (
          previous: ReadonlyMap<string, Option.Option<A>>,
          changed: ReadonlyArray<string>,
        ) => Effect.Effect<ReadonlyMap<string, A>>,
      ) =>
        Effect.suspend(() => {
          const resolvedTopic = resolveTopic(key);
          const fill = (now: number) => {
            if (now !== version) {
              byRun.clear();
              version = now;
            }
            const result = new Map<string, A>();
            const previous = new Map<string, Option.Option<A>>();
            const changed: Array<string> = [];
            const heldChanged: Array<{ readonly run: string; readonly at: number }> = [];
            for (const run of Arr.dedupe(runs)) {
              const at = topicAt(run, resolvedTopic);
              if (!heldRecords.keeps(run)) {
                previous.set(run, Option.none<A>());
                changed.push(run);
                continue;
              }
              const hit = byRun.get(run)?.get(key);
              if (hit?.at === at) {
                result.set(run, hit.value);
                continue;
              }
              const wild = wildcardRevisions.get(run) ?? 0;
              const stale =
                hit !== undefined &&
                resolvedTopic !== undefined &&
                resolvedTopic !== "all" &&
                wild <= hit.at
                  ? Option.some(hit.value)
                  : Option.none<A>();
              previous.set(run, stale);
              changed.push(run);
              heldChanged.push({ run, at });
            }
            if (changed.length === 0) {
              return Effect.succeed(result);
            }
            const done = (sinces: ReadonlyArray<number>) =>
              Effect.tap(read(previous, changed), (values) =>
                Effect.sync(() => {
                  for (const [i, entry] of heldChanged.entries()) {
                    const value = values.get(entry.run);
                    if (
                      value !== undefined &&
                      heldRecords.keeps(entry.run) &&
                      version === now &&
                      cleared <= sinces[i]! &&
                      (fences.get(entry.run) ?? 0) <= sinces[i]! &&
                      topicAt(entry.run, resolvedTopic) === entry.at
                    ) {
                      byRun.set(
                        entry.run,
                        (byRun.get(entry.run) ?? new Map()).set(key, { at: entry.at, value }),
                      );
                    }
                  }
                }),
              ).pipe(
                Effect.map((values) => {
                  for (const [run, value] of values) {
                    result.set(run, value);
                  }
                  return result;
                }),
              );
            if (heldChanged.length === 0) {
              return done([]);
            }
            return Effect.scoped(
              Effect.flatMap(
                Effect.forEach(heldChanged, (entry) => readingFrom(entry.run)),
                done,
              ),
            );
          };
          if (writerVersion !== undefined) {
            return fill(writerVersion());
          }
          if (sql === undefined) {
            return fill(0);
          }
          const active = batchedVersions.get(sql);
          if (active !== undefined) {
            return fill(active.version);
          }
          return Effect.flatMap(versionNow, fill);
        });
      const readMany = (
        runs: ReadonlyArray<string>,
        key: string,
        read: Effect.Effect<ReadonlyMap<string, A>>,
      ) =>
        Effect.suspend(() => {
          const resolvedTopic = resolveTopic(key);
          const fill = (now: number) => {
            if (now !== version) {
              byRun.clear();
              version = now;
            }
            const held = Arr.filter(runs, (run) => heldRecords.keeps(run));
            const ats = Arr.map(held, (run) => topicAt(run, resolvedTopic));
            return Effect.scoped(
              Effect.flatMap(Effect.forEach(held, readingFrom), (sinces) =>
                Effect.tap(read, (values) =>
                  Effect.sync(() => {
                    for (const [i, run] of held.entries()) {
                      const value = values.get(run);
                      if (
                        value !== undefined &&
                        heldRecords.keeps(run) &&
                        version === now &&
                        cleared <= sinces[i]! &&
                        (fences.get(run) ?? 0) <= sinces[i]! &&
                        topicAt(run, resolvedTopic) === ats[i]
                      ) {
                        byRun.set(
                          run,
                          (byRun.get(run) ?? new Map()).set(key, { at: ats[i], value }),
                        );
                      }
                    }
                  }),
                ),
              ),
            );
          };
          if (writerVersion !== undefined) {
            return fill(writerVersion());
          }
          if (sql === undefined) {
            return fill(0);
          }
          const active = batchedVersions.get(sql);
          if (active !== undefined) {
            return fill(active.version);
          }
          return Effect.flatMap(versionNow, fill);
        });
      return Object.assign(lookup, { peek, extend, readMany, extendMany });
    },
    published: (version) => link?.published?.(version),
    versionOf: (sql) =>
      Effect.suspend(() => {
        if (link?.writerVersion !== undefined) {
          return Effect.succeed(link.writerVersion());
        }
        const active = batchedVersions.get(sql);
        if (active !== undefined) {
          return Effect.succeed(active.version);
        }
        return dataVersion(sql, link?.published).pipe(Effect.orDie);
      }),
    batch: <A, E, R>(sql: SqlClient.SqlClient, effect: Effect.Effect<A, E, R>) => {
      if (link?.writerVersion !== undefined) {
        return effect;
      }
      return Effect.acquireUseRelease(
        Effect.suspend(() => {
          const existing = batchedVersions.get(sql);
          if (existing !== undefined) {
            existing.depth += 1;
            return Effect.succeed(existing);
          }
          return Effect.map(dataVersion(sql, link?.published).pipe(Effect.orDie), (now) => {
            const current = batchedVersions.get(sql);
            if (current !== undefined) {
              current.depth += 1;
              current.version = now;
              return current;
            }
            const created = { depth: 1, version: now };
            batchedVersions.set(sql, created);
            return created;
          });
        }),
        () => effect,
        (entry) =>
          Effect.sync(() => {
            entry.depth -= 1;
            if (entry.depth <= 0 && batchedVersions.get(sql) === entry) {
              batchedVersions.delete(sql);
            }
          }),
      );
    },
  };
  const unfinished = (run: string, step: string) =>
    finishes.delete(`${run}\0${step}`) || (strays.get(run)?.delete(step) ?? false);

  return {
    epoch,
    untracked: fs,
    reading,
    writing,
    invalidate,
    wasRead,
    forget,
    heard,
    wrote,
    wroteTasks,
    wroteFacts,
    takeMoved,
    putBack,
    disable,
    observe,
    observeNamed,
    note,
    mirror,
    gone,
    revision,
    factsAt,
    inputsAt,
    latest,
    content,
    highest,
    stamp,
    stampRecord,
    finishedAt,
    unfinished,
    holds,
    heldRecords,
    hold,
    held,
    plansOf,
    planned,
    indexes: () => indexes,
    factsOf: (run: string) => last.get(run),
    liveRuns: () => (listed ??= [...last.values()]),
    liveOrder: () => (order ??= [...last.keys()]),
    changed: Stream.fromPubSub(changes),
  };
});

export type RunModelApi = Effect.Success<ReturnType<typeof makeRunModel>>;

export class RunModel extends Context.Service<RunModel, RunModelApi>()("collie/RunModel") {}

export const runModelLayer = (dir: string, installation: string, link?: ModelLink) =>
  Layer.unwrap(
    makeRunModel(dir, installation, link).pipe(
      Effect.map((model) =>
        Layer.mergeAll(
          Layer.succeed(RunModel, model),
          Layer.succeed(FileSystem.FileSystem, model.writing),
          Layer.succeed(StoreWrites, model.wrote),
          Layer.succeed(HeldRecords, model.heldRecords),
          Layer.succeed(TaskWrites, model.wroteTasks),
          Layer.succeed(FactWrites, model.wroteFacts),
        ),
      ),
    ),
  );
