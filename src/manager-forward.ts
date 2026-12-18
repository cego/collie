import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Str from "effect/String";
import { Effect, FileSystem, Option, Path, Result, Schema, Semaphore, flow } from "effect";
import type { PluginEnv } from "./env";
import { asks } from "./lifecycle";
import { append, pending, read, settle } from "./news";
import type { Item } from "./news";
import { machineName, peersOf } from "./peers";
import type { Peer } from "./peers-model";
import type { ProjectRef } from "./project";
import { ManagerLogEntry } from "./board-model";

const FORWARD = "forward";

const outboxDir = (stateDir: string, installation: string) =>
  Effect.map(Path.Path, (path) => path.join(stateDir, "forward", installation));

export const managerInbox = (stateDir: string, project: string) =>
  Effect.map(Path.Path, (path) =>
    path.join(stateDir, "projects", project, "manager", "inbox.jsonl"),
  );

const outboxes = Effect.fn("ManagerForward.outboxes")(function* (
  stateDir: string,
  installation: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* outboxDir(stateDir, installation);
  const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
  return yield* Effect.forEach(names, (name) =>
    Effect.map(read(path.join(dir, name)), (lines) => ({
      file: path.join(dir, name),
      project: path.basename(name, ".jsonl"),
      items: pending(lines, FORWARD, Number.POSITIVE_INFINITY).items,
    })),
  );
});

export const newsOwed = (stateDir: string, installation: string) =>
  Effect.map(outboxes(stateDir, installation), (all) =>
    Arr.reduce(all, 0, (sum, one) => sum + one.items.length),
  );

const offer = Effect.fn("ManagerForward.offer")(function* (
  env: PluginEnv,
  peer: Peer,
  here: string,
  project: string,
  items: ReadonlyArray<Item>,
) {
  yield* Effect.logInfo(`offered ${items.length} News item(s) of ${project} to ${peer.name}`);
  const taken = yield* asks(
    { ...env, machine: peer.name, pairs: false },
    (client) => client.managerNews({ project, items }),
    {
      origin: "host",
      from: { run: "", agent: "host", machine: { installation: here, name: machineName() } },
    },
  ).pipe(Effect.timeoutOption("15 seconds"));
  const answer = Option.getOrUndefined(taken);
  if (answer === undefined || !answer.ok) {
    const why = answer === undefined ? "no answer within 15 seconds" : answer.error.message;
    yield* Effect.logInfo(`${peer.name} did not take News of ${project}: ${why}`);
    return false;
  }
  return true;
});

export const hostDoor = (here: string) => ({
  origin: "host" as const,
  from: { run: "", agent: "host", machine: { installation: here, name: machineName() } },
});

const locks = new Map<string, Semaphore.Semaphore>();
const lockOf = (installation: string) => {
  let lock = locks.get(installation);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    locks.set(installation, lock);
  }
  return lock;
};

const LogOffer = Schema.Struct({
  project: Schema.String,
  request: Schema.String,
  entry: ManagerLogEntry,
});
const LogOfferJson = Schema.fromJsonString(LogOffer);
const encodeOffer = flow(Schema.encodeResult(LogOfferJson), Result.getOrThrow);
const decodeOffer = Schema.decodeOption(LogOfferJson);

const offerLog = (env: PluginEnv, machine: string, here: string, offered: typeof LogOffer.Type) =>
  asks(
    { ...env, machine, pairs: false },
    (client) => client.managerLog(offered),
    hostDoor(here),
  ).pipe(Effect.timeoutOption("15 seconds"), Effect.map(Option.getOrUndefined));

const logOutbox = (stateDir: string, installation: string) =>
  Effect.map(Path.Path, (path) => path.join(stateDir, "forward-log", installation));

const logsOf = Effect.fn("ManagerForward.logsOf")(function* (
  stateDir: string,
  installation: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* logOutbox(stateDir, installation);
  const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
  const owed = Arr.filter(
    names,
    (name) => !Str.startsWith(".")(name) && Str.endsWith(".json")(name),
  );
  return Arr.map(Arr.sort(owed, Order.String), (name) => path.join(dir, name));
});

let written = 0;

export const logsOwed = (stateDir: string, installation: string) =>
  Effect.map(logsOf(stateDir, installation), (files) => files.length);

// WARNING: an entry is owed until its Project's host takes it; that host keeps one per request, so one offered again after a lost answer changes nothing.
export const offerLogsOwed = (env: PluginEnv, installation: string, here: string) =>
  lockOf(`log:${installation}`).withPermits(1)(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const peer = Option.getOrUndefined(
        Arr.findFirst(yield* peersOf(env.stateDir), (one) => one.installation === installation),
      );
      const files = yield* logsOf(env.stateDir, installation);
      for (const [at, file] of files.entries()) {
        const read = yield* fs.readFileString(file).pipe(Effect.option);
        if (Option.isNone(read)) {
          yield* Effect.logWarning(`${file} could not be read; it is kept and offered again later`);
          return files.length - at;
        }
        const offered = Option.getOrUndefined(decodeOffer(read.value));
        if (offered === undefined) {
          yield* fs.rename(file, `${file}.unreadable`).pipe(Effect.ignore);
          yield* Effect.logWarning(
            `${file} is not a Manager log entry; it is kept as ${file}.unreadable for recovery`,
          );
          continue;
        }
        if (peer === undefined) {
          yield* Effect.logWarning(
            `${installation}, which keeps ${offered.project}, is not paired, so its Manager log still owes ${offered.request}`,
          );
          return files.length - at;
        }
        const answer = yield* offerLog(env, peer.name, here, offered);
        if (answer === undefined || !answer.ok || !answer.value) {
          yield* Effect.logWarning(
            `${peer.name} did not take ${offered.request} for ${offered.project}'s Manager log: ${answer === undefined ? "no answer within 15 seconds" : answer.ok ? "it has no such Project" : answer.error.message}`,
          );
          return files.length - at;
        }
        yield* fs.remove(file).pipe(Effect.ignore);
      }
      return 0;
    }),
  );

export const offerLogEntry = Effect.fn("ManagerForward.offerLog")(function* (
  env: PluginEnv,
  here: string,
  manager: ProjectRef,
  request: string,
  entry: Omit<ManagerLogEntry, "id">,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* logOutbox(env.stateDir, manager.installation);
  yield* fs.makeDirectory(dir, { recursive: true });
  written += 1;
  // WARNING: named by when it was acted, and once per write, so the drain offers in that order and never removes a later write.
  const seq = Str.padStart(12, "0")(String(written));
  const name = `${encodeURIComponent(entry.at)}-${seq}-${encodeURIComponent(`${manager.id}:${request}`)}.json`;
  const staged = path.join(dir, `.${name}.tmp`);
  yield* fs.writeFileString(
    staged,
    encodeOffer({ project: manager.id, request, entry: { ...entry, id: "" } }),
  );
  yield* fs.rename(staged, path.join(dir, name));
  yield* Effect.forkDetach(
    offerLogsOwed(env, manager.installation, here).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning(`a Manager log entry of ${manager.id} was not offered`, cause),
      ),
    ),
  );
});

// WARNING: an outbox item is owed until its Project's host takes it; the receiver adds a key once, so an offer repeated after a lost answer changes nothing.
export const offerOwed = (env: PluginEnv, installation: string, here: string) =>
  lockOf(installation).withPermits(1)(
    Effect.gen(function* () {
      const peer = Option.getOrUndefined(
        Arr.findFirst(yield* peersOf(env.stateDir), (one) => one.installation === installation),
      );
      let owed = 0;
      for (const { file, project, items } of yield* outboxes(env.stateDir, installation)) {
        if (items.length === 0) {
          continue;
        }
        if (peer === undefined || !(yield* offer(env, peer, here, project, items))) {
          owed += items.length;
          continue;
        }
        for (const item of items) {
          yield* settle(file, item.key, "read", FORWARD);
        }
      }
      return owed;
    }),
  );

export const forwardHeard = Effect.fn("ManagerForward.heard")(function* (
  env: PluginEnv,
  here: string,
  newsFile: string,
  elsewhere: ReadonlyMap<string, ProjectRef>,
  heard: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const items = pending(yield* read(newsFile), FORWARD, Number.POSITIVE_INFINITY).items;
  const due = new Set<string>();
  for (const item of items) {
    const ref = heard.includes(item.run) ? elsewhere.get(item.run) : undefined;
    if (ref === undefined) {
      continue;
    }
    const dir = yield* outboxDir(env.stateDir, ref.installation);
    yield* append(path.join(dir, `${ref.id}.jsonl`), item);
    yield* settle(newsFile, item.key, "read", FORWARD);
    due.add(ref.installation);
  }
  for (const installation of due) {
    yield* Effect.forkDetach(
      offerOwed(env, installation, here).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not offer News to a Project's host", cause),
        ),
      ),
    );
  }
});

export const takeForwarded = Effect.fn("ManagerForward.take")(function* (
  stateDir: string,
  from: string,
  project: string,
  items: ReadonlyArray<Item>,
) {
  const file = yield* managerInbox(stateDir, project);
  let added = 0;
  for (const item of items) {
    if (yield* append(file, { ...item, key: `${from}:${item.key}` })) {
      added += 1;
    }
  }
  return added;
});
