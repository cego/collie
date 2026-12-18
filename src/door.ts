import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { isMainThread } from "node:worker_threads";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  PubSub,
  Queue,
  Scheduler,
  Scope,
  Stream,
} from "effect";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSchema from "effect/rpc/RpcSchema";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import { rpcServer } from "./rpc-server";
import * as SocketServer from "effect/socket/SocketServer";
import * as BunSocketServer from "@effect/platform-bun/BunSocketServer";
import { CapabilitiesRpc, IdentityRpc, OFFERED, RunDetailRpc, sortBoard } from "./board-model";
import { encodeBoardMessage, wiredChunk, wiredExit } from "./publication";
import type { Wired } from "./publication";
import type { MrPanel, OfferView } from "./board-model";
import { CardRows, cardRowsLayer } from "./card-rows";
import { faceOf, fullOf } from "./card-face";
import { lastLinesOf } from "./checks";
import { adoptCosts } from "./costs";
import { mrOf } from "./merges";
import type { PluginEnv } from "./env";
import { foregroundLayer } from "./foreground";
import type { AgentInfo } from "./herdr";
import { platformLayer } from "./platform";
import type { PlatformServices } from "./platform";
import { recordFrames } from "./record";
import type { RecordSources } from "./record";
import { hostDatabase, recordsReadLayer } from "./records";
import { Branches } from "./branches";
import type { BranchRun } from "./branches";
import { firstValueTimed } from "./first-value";
import { markFirst } from "./record-marks";
import { RunModel, runModelLayer } from "./run-model";
import type { ModelLink, RunModelApi } from "./run-model";
import { HeldRecords } from "./store-writes";
import type { Moved, RecordTopic } from "./store-writes";
import type { RunFacts } from "./runs";

export interface Listed {
  readonly fact: RunFacts;
  readonly seq: number | null;
}

export interface Opened {
  readonly socket: string;
  readonly env: PluginEnv;
  readonly identity: typeof IdentityRpc.successSchema.Type;
  readonly model:
    | {
        readonly counter: SharedArrayBuffer;
        readonly version: SharedArrayBuffer;
        readonly epoch: string;
        readonly installation: string;
      }
    | undefined;
  readonly costs?: string | undefined;
}

export type Asked =
  | { readonly _tag: "Related"; readonly runId: string; readonly also: ReadonlyArray<string> }
  | { readonly _tag: "Mr"; readonly run: RunFacts; readonly fresh: boolean }
  | { readonly _tag: "Offers"; readonly runId: string };

export type ToDoor =
  | ({ readonly _tag: "Open" } & Opened)
  | {
      readonly _tag: "Response";
      readonly conn: number;
      readonly frame: RpcMessage.FromServerEncoded;
    }
  | {
      readonly _tag: "Touched";
      readonly run: string;
      readonly seq: number;
      readonly facts: boolean;
      readonly topic?: RecordTopic;
    }
  | { readonly _tag: "Invalidated"; readonly path: string }
  | { readonly _tag: "Disabled" }
  | {
      readonly _tag: "Listed";
      readonly runs: ReadonlyArray<Listed>;
      readonly gone: ReadonlyArray<string>;
      readonly order: ReadonlyArray<string> | null;
      readonly alive?: ReadonlyArray<AgentInfo>;
      readonly offers: ReadonlyArray<readonly [string, ReadonlyArray<OfferView>]>;
    }
  | { readonly _tag: "Wrote" }
  | { readonly _tag: "Serving" }
  | { readonly _tag: "Answer"; readonly ask: number; readonly value: unknown };

export interface Unlisted {
  readonly roster: () => ReadonlyArray<RunFacts>;
  full: ReadonlyArray<RunFacts> | null;
  order: ReadonlyArray<string>;
  readonly runs: Map<string, RunFacts | null>;
}

type ListedMessage = Extract<ToDoor, { readonly _tag: "Listed" }>;

export const listDoor = (
  post: (message: ListedMessage) => void,
  listed: (runs: ReadonlyArray<RunFacts>) => ReadonlyArray<Listed>,
  unlisted: Unlisted,
  offered: Map<string, ReadonlyArray<OfferView>>,
) => {
  const posted = new Map<string, RunFacts>();
  let order: ReadonlyArray<string> = [];
  let caughtUp = false;
  const postAll = (runs: ReadonlyArray<RunFacts>, offers: ListedMessage["offers"]) => {
    const ids = Arr.map(runs, (run) => run.id);
    const present = new Set(ids);
    const gone = Arr.filter([...posted.keys()], (id) => !present.has(id));
    const moved = ids.length !== order.length || Arr.some(ids, (id, at) => order[at] !== id);
    const fresh = listed(Arr.filter(runs, (run) => posted.get(run.id) !== run));
    for (const id of gone) {
      posted.delete(id);
    }
    for (const run of runs) {
      posted.set(run.id, run);
    }
    if (moved) {
      order = ids;
    }
    post({ _tag: "Listed", runs: fresh, gone, order: moved ? ids : null, offers });
  };
  const postNamed = (
    named: ReadonlyArray<readonly [string, RunFacts | null]>,
    offers: ListedMessage["offers"],
  ) => {
    const gone = Arr.flatMap(named, ([id, run]) => (run === null && posted.has(id) ? [id] : []));
    const read = Arr.flatMap(named, ([, run]) => (run === null ? [] : [run]));
    const joined = Arr.some(read, (run) => !posted.has(run.id));
    const fresh = listed(Arr.filter(read, (run) => posted.get(run.id) !== run));
    for (const id of gone) {
      posted.delete(id);
    }
    for (const run of read) {
      posted.set(run.id, run);
    }
    const reordered =
      gone.length > 0 ||
      joined ||
      (named.length > 0 &&
        (unlisted.order.length !== order.length ||
          Arr.some(unlisted.order, (id, at) => order[at] !== id)))
        ? unlisted.order
        : null;
    order = reordered ?? order;
    post({ _tag: "Listed", runs: fresh, gone, order: reordered, offers });
  };
  return () => {
    const full = unlisted.full ?? (caughtUp ? null : unlisted.roster());
    caughtUp = true;
    unlisted.full = null;
    const named = [...unlisted.runs];
    unlisted.runs.clear();
    const offers = [...offered];
    offered.clear();
    if (full !== null) {
      postAll(full, named.length === 0 ? offers : []);
    }
    if (full === null || named.length > 0) {
      postNamed(named, offers);
    }
  };
};

export const heldAsListed = (
  model: Pick<RunModelApi, "gone" | "held">,
  listed: Pick<ListedMessage, "runs" | "gone">,
) => {
  model.gone(listed.gone);
  model.held(
    Arr.map(listed.runs, (one) => one.fact.id),
    listed.gone,
  );
};

export const modelListing = <A, E, R>(
  model: RunModelApi,
  unlisted: Unlisted,
  reads: {
    readonly live: Effect.Effect<ReadonlyArray<RunFacts>, E, R>;
    readonly named: (ids: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<RunFacts>, E, R>;
  },
  build: (facts: ReadonlyArray<RunFacts> | undefined, moved: Moved) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    // WARNING: taken before any fact it covers is read, so a write landing during the read moves the next build too.
    const moved = model.takeMoved();
    return yield* Effect.gen(function* () {
      const facts = moved.all ? yield* reads.live : undefined;
      // WARNING: Observed before the build, so each card's key holds the revisions as read; what it finds moved is this build's.
      // WARNING: listed in the step that observes, so a listing running meanwhile cannot split the door's facts from its order.
      if (facts === undefined) {
        const named = Arr.flatMap([...moved.names], (name) =>
          Str.startsWith("run:")(name) ? [Str.slice("run:".length)(name)] : [],
        );
        const read = yield* reads.named(named);
        yield* model.observeNamed(named, read, moved.names).pipe(
          Effect.map(() => {
            const found = new Map(Arr.map(read, (run) => [run.id, run] as const));
            for (const id of named) {
              unlisted.runs.set(id, found.get(id) ?? null);
            }
            unlisted.order = model.liveOrder();
          }),
        );
      } else {
        yield* model.observe(facts, moved.names).pipe(
          Effect.map(() => {
            unlisted.full = facts;
            unlisted.runs.clear();
          }),
        );
      }
      const built = yield* build(facts, moved);
      return { facts, built };
    }).pipe(Effect.onError(() => Effect.sync(() => model.putBack(moved))));
  });

export type FromDoor =
  | { readonly _tag: "Listening" }
  | {
      readonly _tag: "Request";
      readonly conn: number;
      readonly frame: RpcMessage.FromClientEncoded;
    }
  | { readonly _tag: "Gone"; readonly conn: number }
  | {
      readonly _tag: "Touched";
      readonly run: string;
      readonly seq: number;
      readonly facts: boolean;
      readonly topic?: RecordTopic;
    }
  | { readonly _tag: "Finished"; readonly run: string; readonly step: string; readonly seq: number }
  | { readonly _tag: "Unfinished"; readonly run: string; readonly step: string }
  | { readonly _tag: "Ask"; readonly ask: number; readonly asked: Asked }
  | { readonly _tag: "Want"; readonly run: BranchRun }
  | { readonly _tag: "Warmed"; readonly runs: number; readonly ms: number }
  | { readonly _tag: "Slow"; readonly rpc: string; readonly ms: number };

const DoorRpcs = RpcGroup.make(IdentityRpc, RunDetailRpc, CapabilitiesRpc);
const MODELLED = new Set(["identity", "runDetail", "capabilities"]);
const UNMODELLED = new Set(["identity", "capabilities"]);
// WARNING: a client that stops reading is ended at this limit, or it holds the host's memory for as long as it lives.
const OUTBOX_LIMIT = 4096;
const WARMING = 10;
const WIRED_REPLIES = new Set(["runPage", "shown", "boardFresh"]);
type BoardTag = "board" | "faces";
const isBoard = (tag: string): tag is BoardTag => tag === "board" || tag === "faces";

export interface Port<Out, In> {
  readonly post: (message: Out) => void;
  readonly listen: (receive: (message: In) => void) => void;
}

// WARNING: a frame the server refuses is interrupted for its client alone; the loop must go on for every other client.
export const passFrames = <Frame>(
  frames: Queue.Queue<{ readonly conn: number; readonly frame: Frame }>,
  writeRequest: (conn: number, frame: Frame) => Effect.Effect<void>,
) =>
  Queue.take(frames).pipe(
    Effect.flatMap(({ conn, frame }) =>
      writeRequest(conn, frame).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
            ? Effect.logWarning(`a frame from client ${conn} was not taken`, exit.cause)
            : Effect.void,
        ),
      ),
    ),
    Effect.forever,
  );

export interface EngineModel {
  readonly heard: (run: string, seq: number, facts: boolean, topic?: RecordTopic) => void;
  readonly finishedAt: (run: string, step: string, seq: number) => number;
  readonly unfinished: (run: string, step: string) => void;
}

export const engineEnd = <R extends Rpc.AnyWithProps>(
  port: Port<ToDoor, FromDoor>,
  rpcs: RpcGroup.RpcGroup<R>,
) =>
  Effect.gen(function* () {
    const hostScheduler = yield* Scheduler.Scheduler;
    const intake = new Scheduler.MixedScheduler("sync");
    const requests = yield* Queue.unbounded<{
      readonly conn: number;
      readonly frame: RpcMessage.FromClientEncoded;
    }>().pipe(Effect.provideService(Scheduler.Scheduler, intake));
    const disconnects = yield* Queue.unbounded<number>();
    const asks = yield* Queue.unbounded<{ readonly ask: number; readonly asked: Asked }>();
    const wants = yield* Queue.unbounded<BranchRun>();
    const listening = yield* Deferred.make<void>();
    const warmed = yield* Deferred.make<{ readonly runs: number; readonly ms: number }>();
    const slow = yield* Queue.unbounded<{ readonly rpc: string; readonly ms: number }>();
    const clients = new Set<number>();
    const onGone = new Set<(conn: number) => void>();
    let model: EngineModel | undefined;
    port.listen((message) => {
      switch (message._tag) {
        case "Listening":
          return Deferred.doneUnsafe(listening, Effect.void);
        case "Request":
          clients.add(message.conn);
          return Queue.offerUnsafe(requests, message);
        case "Gone":
          clients.delete(message.conn);
          for (const listener of onGone) {
            listener(message.conn);
          }
          return Queue.offerUnsafe(disconnects, message.conn);
        case "Touched":
          return model?.heard(message.run, message.seq, message.facts, message.topic);
        case "Finished":
          return void model?.finishedAt(message.run, message.step, message.seq);
        case "Unfinished":
          return model?.unfinished(message.run, message.step);
        case "Ask":
          return Queue.offerUnsafe(asks, message);
        case "Want":
          return Queue.offerUnsafe(wants, message.run);
        case "Warmed":
          return Deferred.doneUnsafe(warmed, Effect.succeed(message));
        case "Slow":
          return Queue.offerUnsafe(slow, message);
      }
    });
    const protocol = RpcServer.Protocol.make((writeRequest) =>
      Effect.gen(function* () {
        yield* passFrames(requests, (conn, frame) => {
          const write = writeRequest(conn, frame);
          const rpc = frame._tag === "Request" ? rpcs.requests.get(frame.tag) : undefined;
          return rpc !== undefined && RpcSchema.isStreamSchema(rpc.successSchema)
            ? Effect.provideService(write, Scheduler.Scheduler, hostScheduler)
            : write;
        }).pipe(Effect.provideService(Scheduler.Scheduler, intake), Effect.forkScoped);
        yield* Deferred.await(listening);
        return {
          disconnects,
          send: (conn: number, frame: RpcMessage.FromServerEncoded) =>
            Effect.sync(() => port.post({ _tag: "Response", conn, frame })),
          end: () => Effect.void,
          clientIds: Effect.succeed(clients),
          initialMessage: Effect.succeedNone,
          supportsAck: true,
          supportsTransferables: false,
          supportsSpanPropagation: true,
          supportsNotifications: true,
          codecFor: RpcSerialization.ndjson.codecFor,
        };
      }),
    );
    const link: (
      counter: SharedArrayBuffer,
      epoch: string,
      version: SharedArrayBuffer,
    ) => ModelLink = (counter, epoch, version) => {
      const published = new Int32Array(version);
      return {
        counter: new Int32Array(counter),
        epoch,
        touched: (run, seq, facts, topic) =>
          port.post(
            topic === undefined
              ? { _tag: "Touched", run, seq, facts }
              : { _tag: "Touched", run, seq, facts, topic },
          ),
        invalidated: (path) => port.post({ _tag: "Invalidated", path }),
        disabled: () => port.post({ _tag: "Disabled" }),
        published: (now) => Atomics.store(published, 0, now),
      };
    };
    return {
      protocol: Layer.effect(RpcServer.Protocol)(protocol),
      open: (opened: Opened) => port.post({ _tag: "Open", ...opened }),
      link,
      attach: (engine: EngineModel) => {
        model = engine;
      },
      asks,
      wants,
      warmed: Deferred.await(warmed),
      slow,
      post: port.post,
      onGone: (listener: (conn: number) => void) => {
        onGone.add(listener);
        return () => {
          onGone.delete(listener);
        };
      },
      isConnected: (conn: number) => clients.has(conn),
    };
  });

export type EngineEnd = Effect.Success<ReturnType<typeof engineEnd>>;

export const doorThread = Effect.gen(function* () {
  const worker = yield* Effect.acquireRelease(
    Effect.sync(() => new Worker(new URL("./door.ts", import.meta.url).href)),
    (worker) => Effect.sync(() => worker.terminate()),
  );
  const gone = yield* Deferred.make<void>();
  worker.addEventListener("close", () => Deferred.doneUnsafe(gone, Effect.void));
  worker.addEventListener("error", () => Deferred.doneUnsafe(gone, Effect.void));
  const port: Port<ToDoor, FromDoor> = {
    post: (message) => worker.postMessage(message),
    listen: (receive) => worker.addEventListener("message", (event) => receive(event.data)),
  };
  return { port, gone: Deferred.await(gone) };
});

export const relatedOf = (
  facts: ReadonlyMap<string, RunFacts>,
  order: ReadonlyArray<string>,
  runId: string,
  also: ReadonlyArray<string>,
) => {
  const self = facts.get(runId);
  const known = Arr.flatMap(order, (id) => {
    const fact = facts.get(id);
    return fact === undefined ? [] : [fact];
  });
  const listed = new Set(Arr.map(known, (one) => one.id));
  if (self === undefined || !listed.has(runId) || Arr.some(also, (id) => !listed.has(id))) {
    return null;
  }
  const own = new Set(
    Arr.map(
      Arr.filter(known, (one) => (self.task === null ? one.id === runId : one.task === self.task)),
      (one) => one.id,
    ),
  );
  const parents = new Set(
    Arr.map(
      Arr.filter(known, (one) => own.has(one.id)),
      (one) => one.parent,
    ),
  );
  const reads = (one: RunFacts) =>
    own.has(one.id) ||
    parents.has(one.id) ||
    own.has(one.parent ?? "") ||
    own.has(one.requestedBy?.run ?? "");
  const near = Arr.filter(known, (one) => reads(one) || one.requestedBy !== undefined);
  const wanted = new Set(also);
  return Arr.filter(
    [...near, ...Arr.filter(known, (one) => wanted.has(one.id) && !near.includes(one))],
    (one) => reads(one) || wanted.has(one.id),
  );
};

const writerVersionOf = (version: SharedArrayBuffer) => {
  const published = new Int32Array(version);
  return () => Atomics.load(published, 0);
};

export const door = (port: Port<FromDoor, ToDoor>) =>
  Effect.gen(function* () {
    const inbox = yield* Queue.unbounded<ToDoor>();
    port.listen((message) => Queue.offerUnsafe(inbox, message));
    // WARNING: moves made before the door opens are applied once its model is made, not dropped.
    const early: Array<ToDoor> = [];
    let first = yield* Queue.take(inbox);
    while (first._tag !== "Open") {
      early.push(first);
      first = yield* Queue.take(inbox);
    }
    const { socket, env, identity } = first;
    adoptCosts(first.costs);
    const scope = yield* Effect.scope;
    const model =
      first.model === undefined
        ? undefined
        : Context.get(
            yield* Layer.build(
              runModelLayer(env.stateDir, first.model.installation, {
                counter: new Int32Array(first.model.counter),
                epoch: first.model.epoch,
                touched: (run, seq, facts, topic) =>
                  port.post(
                    topic === undefined
                      ? { _tag: "Touched", run, seq, facts }
                      : { _tag: "Touched", run, seq, facts, topic },
                  ),
                invalidated: () => {},
                disabled: () => {},
                writerVersion: writerVersionOf(first.model.version),
              }),
            ),
            RunModel,
          );
    const facts = new Map<string, RunFacts>();
    const read = new Map<string, number | null>();
    const offers = new Map<string, ReadonlyArray<OfferView>>();
    let order: ReadonlyArray<string> = [];
    let alive: ReadonlyArray<AgentInfo> = [];
    const writes = yield* PubSub.unbounded<void>();
    const firstListed = yield* Deferred.make<ReadonlyArray<string>>();
    // WARNING: the engine lists its Runs only once host.db is migrated.
    const migrated = yield* Deferred.make<void>();
    let asked = 0;
    const answers = new Map<number, Deferred.Deferred<unknown>>();
    const ask = (asking: Asked) =>
      Effect.gen(function* () {
        const id = ++asked;
        const answer = yield* Deferred.make<unknown>();
        answers.set(id, answer);
        port.post({ _tag: "Ask", ask: id, asked: asking });
        return yield* Deferred.await(answer).pipe(
          Effect.ensuring(Effect.sync(() => answers.delete(id))),
        );
      });
    const keep = (runs: ReadonlyArray<Listed>) => {
      for (const one of runs) {
        facts.set(one.fact.id, one.fact);
        read.set(one.fact.id, one.seq);
      }
      model?.mirror(Arr.map(runs, (one) => one.fact));
    };

    const conns = new Map<
      number,
      {
        readonly write: (frame: RpcMessage.FromServerEncoded) => Effect.Effect<void>;
        readonly local: Set<string | number>;
        readonly boards: Set<string | number>;
        readonly replies: Set<string | number>;
      }
    >();
    const local = yield* Queue.unbounded<{
      readonly conn: number;
      readonly frame: RpcMessage.FromClientEncoded;
    }>();
    const localGone = yield* Queue.unbounded<number>();
    const engineFrames = yield* Queue.unbounded<{
      readonly conn: number;
      readonly frame: RpcMessage.FromServerEncoded;
    }>();

    // WARNING: until the engine serves, the door answers a board with the projection first.
    let engineServing = false;
    const told = (message: ToDoor) => {
      switch (message._tag) {
        case "Serving":
          return Effect.sync(() => {
            engineServing = true;
          });
        case "Response":
          return Queue.offer(engineFrames, message);
        case "Touched":
          return Effect.sync(() =>
            model?.heard(message.run, message.seq, message.facts, message.topic),
          );
        case "Invalidated":
          return model?.forget(message.path) ?? Effect.void;
        case "Disabled":
          return model?.disable ?? Effect.void;
        case "Listed":
          return Effect.suspend(() => {
            keep(message.runs);
            for (const run of message.gone) {
              facts.delete(run);
              read.delete(run);
              offers.delete(run);
            }
            for (const [run, offered] of message.offers) {
              offers.set(run, offered);
            }
            if (model !== undefined) {
              heldAsListed(model, message);
            }
            if (message.order !== null) {
              order = message.order;
            }
            if (order.length > 0) {
              Deferred.doneUnsafe(firstListed, Effect.succeed(order));
            }
            Deferred.doneUnsafe(migrated, Effect.void);
            if (message.alive !== undefined) {
              alive = message.alive;
            }
            return PubSub.publish(writes, undefined);
          });
        case "Wrote":
          return PubSub.publish(writes, undefined);
        case "Answer": {
          const answer = answers.get(message.ask);
          return answer === undefined ? Effect.void : Deferred.succeed(answer, message.value);
        }
        case "Open":
          return Effect.void;
      }
    };
    yield* Effect.forEach(early, told, { discard: true });
    yield* Queue.take(inbox).pipe(Effect.flatMap(told), Effect.forever, Effect.forkScoped);
    yield* Queue.take(engineFrames).pipe(
      Effect.tap(({ conn, frame }) =>
        Effect.sync(() => {
          if (!("requestId" in frame)) {
            return;
          }
          const waiting = boardsFirst.get(boardKey(conn, frame.requestId));
          if (waiting === undefined) {
            return;
          }
          waiting.answered = true;
          if (frame._tag === "Exit" || waiting.swallow === 0) {
            boardsFirst.delete(boardKey(conn, frame.requestId));
          }
        }),
      ),
      Effect.flatMap(({ conn, frame }) => conns.get(conn)?.write(frame) ?? Effect.void),
      Effect.forever,
      Effect.forkScoped,
    );

    const ours = model === undefined ? UNMODELLED : MODELLED;
    const sources: RecordSources | undefined =
      model === undefined
        ? undefined
        : {
            env,
            everyFinish: true,
            model: {
              ...model,
              note: () => Effect.void,
              finishedAt: (run, step, seq) => {
                const at = model.finishedAt(run, step, seq);
                port.post({ _tag: "Finished", run, step, seq: at });
                return at;
              },
              unfinished: (run, step) => {
                port.post({ _tag: "Unfinished", run, step });
                return model.unfinished(run, step);
              },
            },
            alive: Effect.sync(() => alive),
            offers: (runId) => {
              const held = offers.get(runId);
              return held !== undefined
                ? Effect.succeed(held)
                : ask({ _tag: "Offers", runId }).pipe(
                    // WARNING: the engine answers an `Offers` ask with the Run's offers.
                    Effect.map((asked) => asked as ReadonlyArray<OfferView>),
                  );
            },
            related: (runId, also) =>
              Effect.gen(function* () {
                const held = relatedOf(facts, order, runId, also);
                const current =
                  held !== null &&
                  Arr.every(held, (one) => read.get(one.id) === model.factsAt(one.id));
                if (current) {
                  return held;
                }
                // WARNING: the engine answers a `Related` ask with the Runs it read, as `Listed`.
                const runs = (yield* ask({
                  _tag: "Related",
                  runId,
                  also,
                })) as ReadonlyArray<Listed>;
                keep(Arr.filter(runs, (one) => facts.has(one.fact.id)));
                return Arr.map(runs, (one) => one.fact);
              }),
            mr: (run, fresh) =>
              mrOf(run) === null
                ? Effect.succeed(null)
                : ask({ _tag: "Mr", run, fresh }).pipe(
                    // WARNING: the engine answers an `Mr` ask with the merge watch's panel.
                    Effect.map((panel) => panel as MrPanel | null),
                  ),
          };
    const changes = Stream.fromPubSub(writes);
    const bun = yield* Effect.context<PlatformServices>();
    const withRecords = yield* Effect.cached(
      Deferred.await(migrated).pipe(
        Effect.andThen(
          Layer.buildWithScope(
            model === undefined
              ? recordsReadLayer(env.stateDir)
              : Layer.provide(
                  recordsReadLayer(env.stateDir),
                  Layer.succeed(HeldRecords, model.heldRecords),
                ),
            scope,
          ),
        ),
        Effect.map((records) =>
          Context.add(Context.merge(bun, records), Branches, {
            ...Context.get(records, Branches),
            // WARNING: only the engine's Git sync reads what is wanted, so the door posts it there.
            want: ({ cwd, dir, branch, state }) =>
              Effect.sync(() => port.post({ _tag: "Want", run: { cwd, dir, branch, state } })),
          }),
        ),
      ),
    );
    // WARNING: the engine answers a board only once started, which can take seconds; null where none can be read.
    const projectionOf = (faced: boolean) =>
      Effect.cached(
        Effect.gen(function* () {
          const context = yield* Layer.buildWithScope(
            cardRowsLayer.pipe(
              Layer.provide(Layer.orDie(hostDatabase(env.stateDir, { readonly: true }))),
            ),
            scope,
          );
          const rows = yield* Context.get(context, CardRows).all;
          const views = yield* Effect.forEach(rows, (row) =>
            faced ? Effect.succeed(faceOf(row.view)) : fullOf(row.view, lastLinesOf),
          );
          const tasks = sortBoard(
            Arr.map(rows, (row, at) => ({ ...views[at]!, confirmed: false, asOf: row.at })),
          );
          if (tasks.length === 0) {
            return null;
          }
          const head = {
            _tag: "Snapshot" as const,
            installation: identity.installation ?? "",
            build: identity.build,
            protocol: identity.protocol ?? 0,
            files: true,
            artefacts: true,
            herds: [],
            tasks,
            seq: 0,
          };
          const wired: Wired = {
            wire: encodeBoardMessage(
              identity.development === undefined
                ? head
                : { ...head, development: identity.development },
            ),
          };
          return wired;
        }).pipe(
          Effect.provideContext(bun),
          Effect.catchCause(() => Effect.succeed(null)),
        ),
      );
    // WARNING: the engine answers a board only once started, which can take seconds; null where none can be read.
    const projections = {
      board: yield* projectionOf(false),
      faces: yield* projectionOf(true),
    };
    const boardsFirst = new Map<string, { swallow: number; answered: boolean }>();
    const boardKey = (conn: number, id: string | number) => `${conn}:${id}`;
    const boardAsked = yield* Queue.unbounded<{
      readonly conn: number;
      readonly id: string | number;
      readonly tag: BoardTag;
    }>();
    yield* Queue.take(boardAsked).pipe(
      Effect.flatMap(({ conn, id, tag }) =>
        Effect.flatMap(projections[tag], (snapshot) =>
          Effect.suspend(() => {
            const key = boardKey(conn, id);
            const waiting = boardsFirst.get(key);
            const to = conns.get(conn);
            if (
              snapshot === null ||
              waiting === undefined ||
              waiting.answered ||
              to === undefined
            ) {
              boardsFirst.delete(key);
              return Effect.void;
            }
            waiting.swallow++;
            return to.write({ _tag: "Chunk", requestId: id, values: [snapshot] });
          }),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
    const handlers = DoorRpcs.toLayer({
      identity: () => Effect.succeed(identity),
      capabilities: () => Effect.succeed(OFFERED),
      runDetail: (key) =>
        sources === undefined
          ? Stream.die("the door reads no record without the Run model")
          : Stream.unwrap(
              Effect.map(withRecords, (context) =>
                recordFrames(sources, key, changes).pipe(
                  markFirst("host:emit", key.runId),
                  (frames) =>
                    firstValueTimed(frames, (ms) =>
                      Effect.sync(() => port.post({ _tag: "Slow", rpc: "runDetail", ms })),
                    ),
                  Stream.provideContext(context),
                ),
              ),
            ).pipe(Stream.orDie),
    });
    // WARNING: a new heap runs the record's code slowly until its JIT compiles it, hence the warming.
    if (sources !== undefined) {
      const unheard: RecordSources = {
        ...sources,
        model: {
          ...sources.model,
          finishedAt: (_run, _step, seq) => seq ?? 0,
          unfinished: () => false,
        },
        related: (runId, also) => Effect.succeed(relatedOf(facts, order, runId, also) ?? []),
        offers: (runId) => Effect.succeed(offers.get(runId) ?? []),
        mr: () => Effect.succeed(null),
      };
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          const runs = Arr.take(yield* Deferred.await(firstListed), WARMING);
          const context = yield* withRecords;
          const began = yield* Clock.currentTimeMillis;
          for (const runId of runs) {
            yield* recordFrames(
              unheard,
              { runId, tail: true, pages: 1, refreshMr: false, parts: true },
              Stream.never,
            ).pipe(Stream.runHead, Effect.provideContext(context), Effect.ignore);
          }
          const ms = (yield* Clock.currentTimeMillis) - began;
          port.post({ _tag: "Warmed", runs: runs.length, ms });
        }),
      );
    }
    const localProtocol = RpcServer.Protocol.make((writeRequest) =>
      Effect.gen(function* () {
        yield* passFrames(local, writeRequest).pipe(Effect.forkScoped);
        return {
          disconnects: localGone,
          send: (conn: number, frame: RpcMessage.FromServerEncoded) => {
            const to = conns.get(conn);
            if (to === undefined) {
              return Effect.void;
            }
            if (frame._tag === "Exit") {
              to.local.delete(frame.requestId);
            }
            return to.write(frame);
          },
          end: () => Effect.void,
          clientIds: Effect.sync(() => new Set(conns.keys())),
          initialMessage: Effect.succeedNone,
          supportsAck: true,
          supportsTransferables: false,
          supportsSpanPropagation: true,
          supportsNotifications: true,
          codecFor: RpcSerialization.ndjson.codecFor,
        };
      }),
    );
    yield* Layer.build(
      rpcServer(DoorRpcs).pipe(
        Layer.provide(handlers),
        Layer.provide(Layer.effect(RpcServer.Protocol)(localProtocol)),
      ),
    ).pipe(Scope.provide(scope));

    const server = Context.get(
      yield* Layer.build(BunSocketServer.layer({ path: socket })),
      SocketServer.SocketServer,
    );
    let next = 0;
    const route = (
      conn: number,
      held: Set<string | number>,
      boards: Set<string | number>,
      replies: Set<string | number>,
      frame: RpcMessage.FromClientEncoded,
    ) => {
      if (frame._tag === "Request" && isBoard(frame.tag)) {
        boards.add(frame.id);
      }
      if (frame._tag === "Request" && WIRED_REPLIES.has(frame.tag)) {
        replies.add(frame.id);
      }
      const mine =
        frame._tag === "Request"
          ? ours.has(frame.tag)
          : frame._tag === "Ack" || frame._tag === "Interrupt"
            ? held.has(frame.requestId)
            : false;
      if (frame._tag === "Request" && mine) {
        held.add(frame.id);
      }
      if (mine || frame._tag === "Eof") {
        Queue.offerUnsafe(local, { conn, frame });
      }
      if (frame._tag === "Request" && isBoard(frame.tag) && !engineServing) {
        boardsFirst.set(boardKey(conn, frame.id), { swallow: 0, answered: false });
        Queue.offerUnsafe(boardAsked, { conn, id: frame.id, tag: frame.tag });
      }
      // WARNING: the client's Ack of the door's own chunk is not the engine's to hear.
      if (frame._tag === "Ack") {
        const key = boardKey(conn, frame.requestId);
        const first = boardsFirst.get(key);
        if (first !== undefined && first.swallow > 0) {
          first.swallow--;
          if (first.answered && first.swallow === 0) {
            boardsFirst.delete(key);
          }
          return;
        }
      }
      if (!mine) {
        port.post({ _tag: "Request", conn, frame });
      }
    };
    yield* Effect.forkScoped(
      server.run((client) =>
        Effect.gen(function* () {
          const conn = next++;
          const parser = RpcSerialization.ndjson.makeUnsafe();
          const writer = yield* client.writer;
          const held = new Set<string | number>();
          const boards = new Set<string | number>();
          const replies = new Set<string | number>();
          // WARNING: each client's outbox has its own writer fiber, so a stalled or gone client ends only itself.
          const outbox = yield* Queue.unbounded<string | Uint8Array>();
          const ended = yield* Deferred.make<void>();
          yield* Queue.take(outbox).pipe(
            Effect.flatMap((encoded) => writer.write(encoded)),
            Effect.forever,
            Effect.catchCause(() => Deferred.done(ended, Exit.void)),
            Effect.forkScoped,
          );
          conns.set(conn, {
            local: held,
            boards,
            replies,
            write: (frame) =>
              Effect.sync(() => {
                if (Queue.sizeUnsafe(outbox) >= OUTBOX_LIMIT) {
                  Deferred.doneUnsafe(ended, Exit.void);
                  return;
                }
                const wired = frame._tag === "Chunk" && boards.has(frame.requestId);
                const reply =
                  frame._tag === "Exit" &&
                  replies.has(frame.requestId) &&
                  frame.exit._tag === "Success";
                if (frame._tag === "Exit") {
                  boards.delete(frame.requestId);
                  replies.delete(frame.requestId);
                }
                // WARNING: these frames carry JSON the host encoded once, as Wired values.
                const encoded = wired
                  ? wiredChunk(frame.requestId, frame.values as ReadonlyArray<Wired>)
                  : reply
                    ? wiredExit(frame.requestId, (frame.exit.value as Wired).wire)
                    : parser.encode(frame);
                if (encoded !== undefined) {
                  Queue.offerUnsafe(outbox, encoded);
                }
              }),
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              conns.delete(conn);
              Queue.offerUnsafe(localGone, conn);
              port.post({ _tag: "Gone", conn });
            }),
          );
          const reading = Effect.gen(function* () {
            const { pull } = yield* client.reader;
            for (;;) {
              const chunks = yield* pull;
              for (const chunk of chunks) {
                // WARNING: what a client sends the host is its RPC client's encoded frames.
                for (const frame of parser.decode(
                  chunk,
                ) as ReadonlyArray<RpcMessage.FromClientEncoded>) {
                  route(conn, held, boards, replies, frame);
                }
              }
            }
          });
          yield* Effect.raceFirst(reading, Deferred.await(ended));
        }).pipe(
          Effect.catchReason("SocketError", "SocketCloseError", () => Effect.void),
          Effect.orDie,
          Effect.scoped,
        ),
      ),
    );
    port.post({ _tag: "Listening" });
    return yield* Effect.never;
  }).pipe(Effect.provide(foregroundLayer), Effect.scoped);

declare const self: Worker;

if (!isMainThread) {
  Effect.runFork(
    door({
      post: (message) => self.postMessage(message),
      listen: (receive) =>
        self.addEventListener("message", (event: MessageEvent<ToDoor>) => receive(event.data)),
    }).pipe(
      Effect.provide(platformLayer),
      Effect.catchCause((cause) => Effect.logError("the door has stopped", cause)),
      // WARNING: exits this thread only; the engine stops the host once it has gone.
      Effect.ensuring(Effect.sync(() => process.exit(1))),
    ),
  );
}
