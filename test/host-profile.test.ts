import { expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  Clock,
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Scheduler,
  Schema,
  Tracer,
} from "effect";
import { TestClock } from "effect/testing";
import type { Scope } from "effect";
import type { PlatformServices } from "../src/platform";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import { BUILD, ProfileRpc, connect, socketOf } from "../src/host";
import { relayOf } from "../src/peers";
import { PeersFile } from "../src/peers-model";
import { readEnv } from "../src/env";
import { profileHost } from "../src/lifecycle";
import { CpuProfile, HostProfile, profilerOf } from "../src/cpu-profile";
import { runEffect } from "./support/effect";
import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { until } from "./support/host";
import { MODULES, hosted } from "./support/hosted";
import { startTurnTime, stopTurnTime, TurnScheduler } from "../src/turns";

// WARNING: the preload's default reaches only the first file a process runs, and these tests start hosts.
setDefaultTimeout(30_000);

const busyHost = <A, E>(
  body: (
    herd: Parameters<Parameters<typeof hosted>[1]>[0],
  ) => Effect.Effect<A, E, PlatformServices | Scope.Scope>,
) =>
  hosted(
    "collie-host-profile-",
    (herd) =>
      Effect.gen(function* () {
        const client = yield* connect(herd.world.state);
        const started = yield* client.start({
          project: herd.world.project,
          id: "busy",
          request: yield* (yield* SecureRandom.SecureRandom).uuidV4(),
          input: { note: "spin" },
        });
        yield* until(
          () => client.run({ runId: started.runId }),
          (view) => view?.status.status === "pending",
        );
        return yield* body(herd);
      }),
    [...MODULES, "busy.workflow.ts"],
  );

test("a second profile asked for while one runs is refused, as is one over 10 minutes, and neither stops the one running", () =>
  runEffect(
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const started = yield* Deferred.make<void>();
      const ended = yield* Deferred.make<void>();
      const profile = yield* profilerOf(dir, () =>
        Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(ended)),
      );
      const first = yield* Effect.forkChild(profile({ forMs: 4000, top: 3 }));
      yield* Deferred.await(started);
      const second = yield* Effect.flip(profile({ forMs: 1000, top: 3 }));
      const tooLong = yield* Effect.flip(profile({ forMs: 600_001, top: 3 }));
      expect(Str.startsWith("invalid_state:")(second.reason)).toBe(true);
      expect(Str.startsWith("invalid_input:")(tooLong.reason)).toBe(true);
      yield* Deferred.succeed(ended, undefined);
      expect(Str.startsWith(`${dir}/profiles/`)((yield* Fiber.join(first)).path)).toBe(true);
    }),
  ));

test("a profile times each SQL statement run in its window by its text, and none after it", () =>
  runEffect(
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const db = new Database(":memory:");
      const read = () => db.query("SELECT 'abc' AS a, 1 AS n").all();
      const profile = yield* profilerOf(dir, () => Effect.sync(() => Arr.forEach([1, 2, 3], read)));
      const answered = yield* profile({ forMs: 1000, top: 5 });
      expect(answered.statements).toHaveLength(1);
      expect(answered.statements[0]).toMatchObject({
        sql: "SELECT 'abc' AS a, 1 AS n",
        calls: 3,
        rows: 3,
      });
      read();
      const quiet = yield* profilerOf(dir, () => Effect.void);
      expect((yield* quiet({ forMs: 1000, top: 5 })).statements).toEqual([]);
    }),
  ));

const ProfileOnly = RpcGroup.make(ProfileRpc);

test("the profile RPC ranks the same SQL once for each span that issued it, and once under (no span) for none", () =>
  runEffect(
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const db = new Database(":memory:");
      const read = () => db.query("SELECT 'issued' AS who").all();
      const readsHere = Effect.fn("issuers.here")(function* () {
        yield* Effect.sync(read);
      });
      const readsThere = Effect.fn("issuers.there")(function* () {
        yield* Effect.sync(read);
      });
      const outsideAnyFiber = Effect.callback<void>((resume) => {
        queueMicrotask(() => {
          read();
          resume(Effect.void);
        });
      });
      const handlers = yield* Layer.build(
        ProfileOnly.toLayer({
          profile: yield* profilerOf(dir, () =>
            Effect.all([readsHere(), readsThere(), readsThere(), outsideAnyFiber]),
          ),
        }),
      );
      let answered: (
        response: RpcMessage.FromServer<RpcGroup.Rpcs<typeof ProfileOnly>>,
      ) => Effect.Effect<void> = () => Effect.void;
      const served = yield* RpcServer.makeNoSerialization(ProfileOnly, {
        onFromServer: (response) => answered(response),
      }).pipe(Effect.provideContext(handlers));
      const client = yield* RpcClient.makeNoSerialization(ProfileOnly, {
        supportsAck: true,
        onFromClient: ({ message }) => served.write(0, message),
      });
      answered = client.write;
      const profile = yield* client.client.profile({ forMs: 1000, top: 1000 });
      expect(
        Arr.sort(
          Arr.map(
            Arr.filter(profile.statements, (one) => one.sql === "SELECT 'issued' AS who"),
            (one) => `${one.span} ${one.calls}`,
          ),
          Str.Order,
        ),
      ).toEqual(["(no span) 1", "issuers.here 1", "issuers.there 2"]);
    }),
  ));

const threadMs = () => {
  const used = process.threadCpuUsage();
  return (used.user + used.system) / 1000;
};

const spinFor = (ms: number) => {
  const until = threadMs() + ms;
  while (threadMs() < until) {
    continue;
  }
};

const profiledOverRpc = (dir: string, window: Effect.Effect<unknown>) =>
  Effect.gen(function* () {
    const handlers = yield* Layer.build(
      ProfileOnly.toLayer({
        profile: yield* profilerOf(dir, () => Effect.asVoid(window)),
      }),
    );
    let answered: (
      response: RpcMessage.FromServer<RpcGroup.Rpcs<typeof ProfileOnly>>,
    ) => Effect.Effect<void> = () => Effect.void;
    const served = yield* RpcServer.makeNoSerialization(ProfileOnly, {
      onFromServer: (response) => answered(response),
    }).pipe(Effect.provideContext(handlers));
    const client = yield* RpcClient.makeNoSerialization(ProfileOnly, {
      supportsAck: true,
      onFromClient: ({ message }) => served.write(0, message),
    });
    answered = client.write;
    return yield* client.client.profile({ forMs: 1000, top: 1000 });
  });

test("the profile RPC credits the CPU its turns used to the innermost span running, a fiber in no span to (no span), and nothing once its window ends", () =>
  runEffect(
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const turns = new TurnScheduler();
      const spin = (ms: number) => Effect.sync(() => spinFor(ms));
      const inner = Effect.fn("turns.inner")(function* () {
        yield* spin(5);
      });
      const busy = (step: Effect.Effect<void>) =>
        Effect.forEach(Arr.range(1, 6), () => Effect.andThen(Effect.yieldNow, step), {
          discard: true,
        });
      const here = Effect.fn("turns.here")(function* () {
        yield* busy(
          Effect.gen(function* () {
            yield* inner();
            spinFor(5);
          }),
        );
      });
      const there = Effect.fn("turns.there")(function* () {
        yield* busy(spin(5));
      });
      const blocked = new Int32Array(new SharedArrayBuffer(4));
      const asleep = Effect.fn("turns.asleep")(function* () {
        yield* busy(Effect.sync(() => Atomics.wait(blocked, 0, 0, 5)));
      });
      const inNoSpan = Effect.flatMap(Effect.context<never>(), (context) =>
        Effect.promise(() =>
          Effect.runPromiseWith(Context.omit(Tracer.ParentSpan)(context))(busy(spin(5))),
        ),
      );
      const after = Effect.fn("turns.after")(function* () {
        return yield* Effect.forever(Effect.andThen(Effect.yieldNow, spin(1)));
      });
      let afterwards: Fiber.Fiber<never> | undefined;
      const profile = yield* profiledOverRpc(
        dir,
        Effect.all([here(), there(), asleep(), inNoSpan], {
          concurrency: "unbounded",
        }).pipe(
          Effect.andThen(
            Effect.map(Effect.forkDetach(after()), (fiber) => {
              afterwards = fiber;
            }),
          ),
          Effect.provideService(Scheduler.Scheduler, turns),
        ),
      );
      yield* Fiber.interrupt(afterwards!);
      const byName = new Map(Arr.map(profile.turns, (one) => [one.span, one] as const));
      for (const span of ["turns.here", "turns.inner", "turns.there", "(no span)"]) {
        expect(byName.get(span)?.ms ?? 0).toBeGreaterThanOrEqual(20);
        expect(byName.get(span)!.share).toBeGreaterThan(0);
      }
      expect(byName.get("turns.here")!.ms).toBeLessThan(byName.get("turns.inner")!.ms * 2);
      expect(byName.get("turns.asleep")?.ms ?? 0).toBeLessThan(10);
      expect(byName.has("turns.after")).toBe(false);
    }),
  ));

test("turn time opened and closed inside one task counts only what ran between them, and a span's work after its child returns as its own", () =>
  runEffect(
    Effect.gen(function* () {
      let childActual = 0;
      let parentActual = 0;
      let outerActual = 0;
      const child = Effect.fn("window.child")(function* () {
        yield* Effect.sync(() => {
          const started = threadMs();
          spinFor(10);
          childActual += threadMs() - started;
        });
      });
      const parent = Effect.fn("window.parent")(function* () {
        yield* Effect.yieldNow;
        const before = threadMs();
        spinFor(50);
        outerActual += threadMs() - before;
        const windowStarted = threadMs();
        startTurnTime();
        const first = threadMs();
        spinFor(20);
        parentActual += threadMs() - first;
        yield* child();
        const second = threadMs();
        spinFor(30);
        parentActual += threadMs() - second;
        const counted = stopTurnTime();
        const windowActual = threadMs() - windowStarted;
        const after = threadMs();
        spinFor(50);
        outerActual += threadMs() - after;
        return { ...counted, windowActual };
      });
      const { bySpan, mainThreadMs, windowActual } = yield* parent().pipe(
        Effect.provideService(Scheduler.Scheduler, new TurnScheduler()),
      );
      expect(bySpan.get("window.parent")).toBeGreaterThanOrEqual(parentActual - 1);
      expect(bySpan.get("window.parent")).toBeLessThan(parentActual + 30);
      expect(bySpan.get("window.child")).toBeGreaterThanOrEqual(childActual - 1);
      expect(bySpan.get("window.child")).toBeLessThan(childActual + 25);
      expect(mainThreadMs).toBeLessThanOrEqual(windowActual + 1);
      expect(mainThreadMs).toBeLessThan(windowActual + outerActual * 0.5);
    }),
  ));

test("a profile opened mid-turn by a fiber that then yields credits what that fiber ran before yielding to its span", () =>
  runEffect(
    Effect.gen(function* () {
      const opener = Effect.fn("opener.busy")(function* () {
        yield* Effect.yieldNow;
        startTurnTime();
        spinFor(40);
        yield* Effect.yieldNow;
        return stopTurnTime();
      });
      const { bySpan } = yield* opener().pipe(
        Effect.provideService(Scheduler.Scheduler, new TurnScheduler()),
      );
      expect(bySpan.get("opener.busy")).toBeGreaterThanOrEqual(38);
    }),
  ));

test("a profile opener's span stops being charged when its task yields, not when the turn ends", () =>
  runEffect(
    Effect.gen(function* () {
      const turns = new TurnScheduler();
      let briefActual = 0;
      const opener = Effect.fn("opener.brief")(function* () {
        turns.makeDispatcher().scheduleTask(() => spinFor(40), 1);
        yield* Effect.yieldNow;
        startTurnTime();
        const started = threadMs();
        spinFor(2);
        briefActual = threadMs() - started;
        yield* Effect.yieldNow;
        return stopTurnTime();
      });
      const { bySpan } = yield* opener().pipe(Effect.provideService(Scheduler.Scheduler, turns));
      expect(bySpan.get("opener.brief")).toBeGreaterThanOrEqual(2);
      expect(bySpan.get("opener.brief")).toBeLessThan(briefActual + 25);
    }),
  ));

test("a profile opened by a fiber a callback resumed outside any turn charges nothing that callbacks run before it resumes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const later = (work: () => void) => Effect.promise(() => Promise.resolve().then(work));
      const outside = Effect.fn("callback.opened")(function* () {
        yield* later(() => {});
        startTurnTime();
        yield* later(() => spinFor(40));
        return stopTurnTime();
      });
      const { bySpan } = yield* outside().pipe(
        Effect.provideService(Scheduler.Scheduler, new TurnScheduler()),
      );
      expect(bySpan.get("callback.opened") ?? 0).toBeLessThan(10);
    }),
  ));

test("a profile opened and closed by a fiber a callback resumed outside any turn charges nothing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const window = Effect.fn("callback.window")(function* () {
        yield* Effect.promise(() => Promise.resolve());
        startTurnTime();
        spinFor(20);
        return stopTurnTime();
      });
      const { bySpan } = yield* window().pipe(
        Effect.provideService(Scheduler.Scheduler, new TurnScheduler()),
      );
      expect(bySpan.get("callback.window") ?? 0).toBeLessThan(5);
    }),
  ));

test("a profile opener resumed by a join keeps its credit when the next joiner resumes in the same task", () =>
  runEffect(
    Effect.gen(function* () {
      const target = yield* Effect.forkChild(Effect.yieldNow.pipe(Effect.repeat({ times: 3 })));
      const first = Effect.fn("joiner.first")(function* () {
        yield* Fiber.join(target);
        startTurnTime();
        spinFor(20);
        yield* Effect.yieldNow;
        return stopTurnTime();
      });
      const second = Effect.fn("joiner.second")(function* () {
        yield* Fiber.join(target);
      });
      const [{ bySpan }] = yield* Effect.all([first(), second()], { concurrency: "unbounded" });
      expect(bySpan.get("joiner.first") ?? 0).toBeGreaterThanOrEqual(18);
    }).pipe(Effect.provideService(Scheduler.Scheduler, new TurnScheduler())),
  ));

test("a profile opened just after a fiber switches scheduler mid-turn still credits the turn it opened in", () =>
  runEffect(
    Effect.gen(function* () {
      const opener = Effect.fn("switched.opener")(function* () {
        startTurnTime();
        spinFor(20);
        yield* Effect.yieldNow;
        return stopTurnTime();
      });
      const { bySpan } = yield* Effect.gen(function* () {
        yield* Effect.yieldNow;
        return yield* opener().pipe(
          Effect.provideService(Scheduler.Scheduler, new TurnScheduler()),
        );
      }).pipe(Effect.provideService(Scheduler.Scheduler, new TurnScheduler()));
      expect(bySpan.get("switched.opener") ?? 0).toBeGreaterThanOrEqual(18);
    }),
  ));

test("a turn whose task throws leaves no turn running for a profile opened after it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const turns = new TurnScheduler();
      const dispatcher = turns.makeDispatcher();
      dispatcher.scheduleTask(() => {
        throw new Error("task failed");
      }, 0);
      expect(() => dispatcher.flush()).toThrow("task failed");
      const window = Effect.fn("after.failed")(function* () {
        yield* Effect.promise(() => Promise.resolve());
        startTurnTime();
        spinFor(20);
        return stopTurnTime();
      });
      const { bySpan } = yield* window().pipe(Effect.provideService(Scheduler.Scheduler, turns));
      expect(bySpan.get("after.failed") ?? 0).toBeLessThan(5);
    }),
  ));

test("a profile opener started inline by its parent stops being charged when it yields back to that parent", () =>
  runEffect(
    Effect.gen(function* () {
      let openerActual = 0;
      const opener = Effect.fn("inline.opener")(function* () {
        startTurnTime();
        const started = threadMs();
        spinFor(20);
        openerActual = threadMs() - started;
        yield* Effect.yieldNow;
      });
      const parent = Effect.fn("inline.parent")(function* () {
        yield* Effect.yieldNow;
        const child = yield* Effect.forkChild(opener(), { startImmediately: true });
        spinFor(40);
        yield* Fiber.join(child);
        return stopTurnTime();
      });
      const { bySpan } = yield* parent().pipe(
        Effect.provideService(Scheduler.Scheduler, new TurnScheduler()),
      );
      expect(bySpan.get("inline.opener") ?? 0).toBeGreaterThanOrEqual(18);
      expect(bySpan.get("inline.opener") ?? 0).toBeLessThan(openerActual + 25);
      expect(bySpan.get("inline.parent") ?? 0).toBeGreaterThanOrEqual(38);
    }),
  ));

test("the instruction a fiber resumes with after an automatic yield counts to that fiber's span", () =>
  runEffect(
    Effect.gen(function* () {
      const busy = Effect.fn("resumed.busy")(function* () {
        yield* Effect.void;
        yield* Effect.sync(() => spinFor(40));
      });
      const { bySpan } = yield* Effect.gen(function* () {
        yield* Effect.yieldNow;
        startTurnTime();
        yield* busy();
        return stopTurnTime();
      }).pipe(
        Effect.provideService(Scheduler.MaxOpsBeforeYield, 2),
        Effect.provideService(Scheduler.Scheduler, new TurnScheduler()),
      );
      expect(bySpan.get("resumed.busy")).toBeGreaterThanOrEqual(38);
      expect(bySpan.get("(no span)") ?? 0).toBeLessThan(20);
    }),
  ));

test("a profile of the host while it runs a busy function ranks that function first and keeps the profile", () =>
  busyHost(({ world, env }) =>
    Effect.gen(function* () {
      const tooLong = yield* profileHost(env, { forMs: 600_001, top: 5 });
      expect(tooLong.ok ? null : tooLong.error.code).toBe("invalid_input");
      const answered = yield* profileHost(env, { forMs: 2000, top: 5 });
      if (!answered.ok) {
        throw new Error(answered.error.message);
      }
      const profile = yield* Schema.decodeUnknownEffect(HostProfile)(answered.data);
      expect(profile.functions[0]!.name).toBe("spinForTheProfile");
      expect(Str.startsWith(`${world.state}/`)(profile.path)).toBe(true);
      expect(Str.endsWith(".cpuprofile")(profile.path)).toBe(true);
      const kept = yield* Schema.decodeEffect(Schema.fromJsonString(CpuProfile))(
        yield* (yield* FileSystem.FileSystem).readFileString(profile.path),
      );
      expect(kept.nodes.length).toBeGreaterThan(0);
      expect(kept.samples.length).toBe(kept.timeDeltas.length);
      expect(profile.windowMs).toBeGreaterThanOrEqual(2000);
      expect(profile.cpu.mainThreadMs).toBeGreaterThan(100);
      expect(profile.cpu.mainThreadMs).toBeLessThanOrEqual(profile.windowMs);
      expect(profile.cpu.processMs).toBeGreaterThanOrEqual(profile.cpu.mainThreadMs);
      expect(profile.functions[0]!.selfMs).toBeLessThanOrEqual(2 * profile.cpu.mainThreadMs);
    }),
  ));

const Frame = Schema.fromJsonString(
  Schema.Struct({
    _tag: Schema.String,
    id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
    tag: Schema.optionalKey(Schema.String),
  }),
);
const decodeFrame = Schema.decodeUnknownOption(Frame);
interface IdentityAnswer {
  readonly build: string;
  readonly pid: number;
  readonly dir: string;
}
const pong = `${JSON.stringify({ _tag: "Pong" })}\n`;
const exitLine = (requestId: string | number | undefined, value: IdentityAnswer | HostProfile) =>
  `${JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Success", value } })}\n`;
const ranked: HostProfile = {
  path: "/stand-in.cpuprofile",
  windowMs: 500,
  cpu: { processMs: 1, mainThreadMs: 1 },
  functions: [],
  statements: [],
  turns: [],
};

// WARNING: a host ranking a long profile answers no ping until its answer is sent; this one does the same until the test answers.
const silentWhileProfiling = (dir: string, peer?: string) =>
  Effect.gen(function* () {
    const run = Effect.runForkWith(yield* Effect.context<never>());
    const profiled = yield* Deferred.make<() => void>();
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        let pending = "";
        let silent = false;
        let relayed = peer === undefined;
        return Bun.listen({
          unix: peer === undefined ? socketOf(dir) : relayOf(dir, peer),
          socket: {
            data: (socket, chunk) => {
              pending += chunk.toString();
              const lines = Str.split(pending, "\n");
              pending = lines.pop() ?? "";
              if (!relayed && lines.length > 0) {
                relayed = true;
                lines.shift();
                socket.write(`${JSON.stringify({ ok: true })}\n`);
              }
              for (const frame of Arr.getSomes(Arr.map(lines, (line) => decodeFrame(line)))) {
                const exit = (value: IdentityAnswer | HostProfile) =>
                  socket.write(exitLine(frame.id, value));
                if (frame._tag === "Ping" && !silent) {
                  socket.write(pong);
                } else if (frame.tag === "identity") {
                  exit({ build: BUILD, pid: process.pid, dir });
                } else if (frame.tag === "profile") {
                  silent = true;
                  run(
                    Deferred.succeed(profiled, () => {
                      silent = false;
                      exit(ranked);
                    }),
                  );
                }
              }
            },
          },
        });
      }),
      (listener) => Effect.sync(() => listener.stop(true)),
    );
    return profiled;
  });

test("a profile's client waits out a host silent past the default ping timeout, and no later than the window and a minute, on this Machine or a paired one", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const answeredAfter = (silentMs: number, peer?: string) =>
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectoryScoped({
            prefix: "collie-profile-wait-",
          });
          if (peer !== undefined) {
            yield* fs.makeDirectory(`${dir}/peers`);
            yield* fs.writeFileString(
              `${dir}/peers.json`,
              yield* Schema.encodeEffect(PeersFile)([
                { installation: "far", name: peer, dials: "out", secret: "s" },
              ]),
            );
          }
          const profiled = yield* silentWhileProfiling(dir, peer);
          const clock = yield* TestClock.make();
          yield* clock.setTime(yield* Clock.currentTimeMillis);
          const asked = yield* Effect.forkChild(
            profileHost(
              {
                ...readEnv({ HOME: dir, COLLIE_STATE_DIR: dir }),
                machine: peer,
              },
              { forMs: 500, top: 5 },
            ).pipe(Effect.provideService(Clock.Clock, clock)),
          );
          const answer = yield* Deferred.await(profiled);
          yield* clock.adjust(silentMs);
          answer();
          return yield* Fiber.join(asked);
        });
      const answers = yield* Effect.all(
        Arr.flatMap([undefined, "far"], (peer) => [
          answeredAfter(59_000, peer),
          answeredAfter(61_000, peer),
        ]),
        { concurrency: "unbounded" },
      );
      expect(
        Arr.map(answers, (answered) => (answered.ok ? answered.data : answered.error.message)),
      ).toEqual([
        ranked,
        expect.stringContaining("no profile within 1m 500ms"),
        ranked,
        expect.stringContaining("no profile within 1m 500ms"),
      ]);
    }),
  ));
