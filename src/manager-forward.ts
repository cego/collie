import * as Arr from "effect/Array";
import { Effect, FileSystem, Option, Path, Semaphore } from "effect";
import type { PluginEnv } from "./env";
import { asks } from "./lifecycle";
import { append, pending, read, settle } from "./news";
import type { Item } from "./news";
import { machineName, peersOf } from "./peers";
import type { Peer } from "./peers-model";
import type { ProjectRef } from "./project";
import type { ManagerLogEntry } from "./board-model";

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

// WARNING: offered once; a Project's host that cannot take it now does not get it later.
export const offerLogEntry = Effect.fn("ManagerForward.offerLog")(function* (
  env: PluginEnv,
  here: string,
  manager: ProjectRef,
  request: string,
  entry: Omit<ManagerLogEntry, "id">,
) {
  const peer = Option.getOrUndefined(
    Arr.findFirst(yield* peersOf(env.stateDir), (one) => one.installation === manager.installation),
  );
  if (peer === undefined) {
    return yield* Effect.logWarning(
      `${manager.installation}, which keeps ${manager.id}, is not paired, so its Manager log misses ${request}`,
    );
  }
  const taken = yield* asks(
    { ...env, machine: peer.name, pairs: false },
    (client) => client.managerLog({ project: manager.id, request, entry: { ...entry, id: "" } }),
    hostDoor(here),
  ).pipe(Effect.timeoutOption("15 seconds"));
  const answer = Option.getOrUndefined(taken);
  if (answer === undefined || !answer.ok) {
    yield* Effect.logWarning(
      `${peer.name} did not take ${request} for ${manager.id}'s Manager log: ${answer === undefined ? "no answer within 15 seconds" : answer.error.message}`,
    );
  }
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
