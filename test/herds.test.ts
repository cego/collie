import { afterEach, beforeEach, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber, FileSystem, Option, Schedule, Stream } from "effect";
import * as Str from "effect/String";
import * as Arr from "effect/Array";
import { Herdr, sameRoster } from "../src/herdr";
import type { AgentInfo } from "../src/herdr";
import type { PlatformServices } from "../src/platform";
import { agentsIn, focusPane } from "../src/herds";
import type { AgentEntry } from "../src/registry";
import { newTask, readTask, writeTask } from "../src/task";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";

let rig: Rig;

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* rig.startCore();
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

const registered: (agent: string, terminal: string) => AgentEntry = (agent, terminal) => ({
  role: "implementer",
  agent,
  paneId: terminal,
  workspaceId: null,
  runId: "r1",
  workflow: "implement",
  at: "2026-11-16T00:00:00Z",
  incarnation: { terminalId: terminal, agentSession: null, backend: "core" },
});

test("the agent roster is core's as subscribed, and moves only when an agent comes, goes or changes state", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      const herdr = new Herdr(rig.pluginEnv());
      const subscribed = yield* Deferred.make<void>();
      const idle = yield* Deferred.make<void>();
      const rosters = herdr.agentRoster().pipe(
        Stream.map((alive) => Arr.map(alive, (agent) => `${agent.name}:${agent.status}`)),
        Stream.tap((names) =>
          names.length === 0
            ? Deferred.succeed(subscribed, undefined)
            : names.includes("impl-1:idle")
              ? Deferred.succeed(idle, undefined)
              : Effect.void,
        ),
        Stream.takeUntil((names) => names.includes("impl-1:working")),
        Stream.runCollect,
        Effect.timeoutOption("10 seconds"),
        Effect.forkChild,
      );
      const seen = yield* rosters;
      yield* Deferred.await(subscribed);
      yield* rig.addAgent("impl-1");
      yield* Deferred.await(idle);
      core.cd("impl-1", "/elsewhere");
      yield* core.print("impl-1", "output moves no agent\n");
      yield* core.report("impl-1", "working");
      expect(yield* Fiber.join(seen)).toEqual(
        Option.some([[], ["impl-1:unknown"], ["impl-1:idle"], ["impl-1:working"]]),
      );
    }),
  ));

const subscribesIn = (logPath: string) =>
  Effect.map(
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(logPath)),
    (log) =>
      Arr.filter(Str.split(log, "\n"), (line) => Str.includes('"cmd":"events.subscribe"')(line))
        .length,
  );

test("every kind of follower of core's events, and status reads, share one subscription, and each follower still sees every move", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      const herdr = new Herdr(rig.pluginEnv());
      const followers = (follow: () => Stream.Stream<void, never, PlatformServices>) =>
        Effect.forEach(
          Arr.makeBy(3, () => Deferred.makeUnsafe<void>()),
          (started) =>
            Effect.map(
              follow().pipe(
                Stream.tap(() => Deferred.succeed(started, undefined)),
                Stream.runCount,
                Effect.forkChild,
              ),
              (counted) => ({ started, counted }),
            ),
        );
      const ended = yield* followers(() => herdr.terminalsEnded());
      const told = yield* followers(() => herdr.agentTold("impl-1"));
      const readers = Arr.makeBy(3, () => ({
        subscribed: Deferred.makeUnsafe<void>(),
        idle: Deferred.makeUnsafe<void>(),
      }));
      const seen = yield* Effect.forEach(readers, (reader) =>
        herdr.agentRoster().pipe(
          Stream.tap((alive) =>
            alive.length === 0
              ? Deferred.succeed(reader.subscribed, undefined)
              : Arr.some(alive, (agent) => agent.name === "impl-1" && agent.status === "idle")
                ? Deferred.succeed(reader.idle, undefined)
                : Effect.void,
          ),
          Stream.takeUntil((alive) => Arr.some(alive, (agent) => agent.status === "idle")),
          Stream.runDrain,
          Effect.timeoutOption("10 seconds"),
          Effect.forkChild,
        ),
      );
      yield* Effect.forEach([...ended, ...told], (one) => Deferred.await(one.started));
      yield* Effect.forEach(readers, (reader) => Deferred.await(reader.subscribed));
      yield* rig.addAgent("impl-1");
      yield* Effect.forEach(seen, Fiber.join);
      expect(yield* herdr.agentStatus("impl-1")).toBe("idle");
      yield* Effect.forEach([...ended, ...told], (one) => Fiber.interrupt(one.counted));
      expect(Arr.map(readers, (reader) => Deferred.isDoneUnsafe(reader.idle))).toEqual(
        Arr.makeBy(3, () => true),
      );
      expect(yield* subscribesIn(core.logPath)).toBe(1);
    }),
  ));

test("a status read keeps core's subscription after the last follower stops", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      const herdr = new Herdr(rig.pluginEnv());
      yield* rig.addAgent("impl-1");
      const started = yield* Deferred.make<void>();
      const following = yield* herdr.terminalsEnded().pipe(
        Stream.tap(() => Deferred.succeed(started, undefined)),
        Stream.runDrain,
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* herdr.agentStatus("impl-1");
      yield* Fiber.interrupt(following);
      yield* herdr.agentStatus("impl-1");
      expect(yield* subscribesIn(core.logPath)).toBe(1);
    }),
  ));

test("a status read cancelled while core's snapshot is on its way leaves no subscription open", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      const herdr = new Herdr(rig.pluginEnv());
      yield* rig.addAgent("impl-1");
      const release = core.hold("events.subscribe");
      const reading = yield* Effect.forkChild(herdr.agentStatus("impl-1"));
      yield* Effect.repeat(subscribesIn(core.logPath), {
        until: (count) => count > 0,
        schedule: Schedule.spaced("20 millis"),
      });
      yield* Fiber.interrupt(reading);
      release();
      const started = yield* Deferred.make<void>();
      const following = yield* herdr.terminalsEnded().pipe(
        Stream.tap(() => Deferred.succeed(started, undefined)),
        Stream.runDrain,
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(following);
      const open = yield* Effect.repeat(Effect.sync(core.subscriptions), {
        until: (count) => count === 0,
        schedule: Schedule.spaced("20 millis"),
      }).pipe(Effect.timeoutOption("3 seconds"));
      expect(open).toEqual(Option.some(0));
    }),
  ));

test("an agent whose state moved while core's events were down is named when the roster resyncs", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      const herdr = new Herdr(rig.pluginEnv());
      const resynced: Array<string> = [];
      const working = yield* Deferred.make<void>();
      const idleAgain = yield* Deferred.make<void>();
      yield* herdr
        .agentRoster((agent, missed) => {
          if (missed) {
            resynced.push(agent);
          }
        })
        .pipe(
          Stream.map((alive) => Arr.map(alive, (agent) => `${agent.name}:${agent.status}`)),
          Stream.runForEach((names) =>
            names.includes("impl-1:working")
              ? Deferred.succeed(working, undefined)
              : names.includes("impl-1:idle") && Deferred.isDoneUnsafe(working)
                ? Deferred.succeed(idleAgain, undefined)
                : Effect.void,
          ),
          Effect.forkChild,
        );
      yield* rig.addAgent("impl-1");
      yield* core.report("impl-1", "working");
      yield* Deferred.await(working).pipe(Effect.timeout("10 seconds"));
      const release = core.hold("events.subscribe");
      yield* core.dropEvents;
      yield* core.report("impl-1", "idle");
      release();
      yield* Deferred.await(idleAgain).pipe(Effect.timeout("10 seconds"));
      expect(resynced).toEqual(["impl-1"]);
    }),
  ));

test("an agent whose turn advanced while core's events were down, its status unchanged, is named when the roster resyncs", () =>
  runEffect(
    Effect.gen(function* () {
      const core = yield* rig.startCore();
      const herdr = new Herdr(rig.pluginEnv());
      const idle = yield* Deferred.make<void>();
      const resynced = yield* Deferred.make<string>();
      yield* herdr
        .agentRoster((agent, missed) => {
          if (missed) {
            Deferred.doneUnsafe(resynced, Effect.succeed(agent));
          }
        })
        .pipe(
          Stream.runForEach((alive) =>
            Arr.some(alive, (agent) => agent.name === "impl-1" && agent.status === "idle")
              ? Deferred.succeed(idle, undefined)
              : Effect.void,
          ),
          Effect.forkChild,
        );
      yield* rig.addAgent("impl-1");
      yield* Deferred.await(idle).pipe(Effect.timeout("10 seconds"));
      const release = core.hold("events.subscribe");
      yield* core.dropEvents;
      yield* core.turnEnds("impl-1");
      release();
      expect(yield* Deferred.await(resynced).pipe(Effect.timeout("10 seconds"))).toBe("impl-1");
    }),
  ));

test("a roster whose agent moved its cwd, or whose agents came in another order, is a new roster", () => {
  const agent: (name: string, cwd: string) => AgentInfo = (name, cwd) => ({
    name,
    paneId: `t-${name}`,
    status: "working",
    terminalId: `t-${name}`,
    cwd,
    foregroundCwd: cwd,
  });
  const roster = [agent("a", "/p/a"), agent("b", "/p/b")];
  expect(sameRoster(roster, [agent("a", "/p/a"), agent("b", "/p/b")])).toBe(true);
  expect(sameRoster(roster, [agent("a", "/p/a"), agent("b", "/elsewhere")])).toBe(false);
  expect(sameRoster(roster, [agent("b", "/p/b"), agent("a", "/p/a")])).toBe(false);
  expect(
    sameRoster(roster, [agent("a", "/p/a"), { ...agent("b", "/p/b"), foregroundCwd: "/tmp" }]),
  ).toBe(true);
  expect(sameRoster([agent("a", "/p/a\nt-b b working /p/b")], roster)).toBe(false);
});

test("a new Task records its Herd, and one recorded before the field still loads", () =>
  runEffect(
    Effect.gen(function* () {
      const task = yield* newTask({ workspace: "w1", label: "a | b", cwd: "/p", herd: "herd-1" });
      yield* writeTask(task);
      expect((yield* readTask(task.id))?.herd).toBe("herd-1");

      const { herd: _, ...older } = { ...task, id: "task-old" };
      yield* writeTask(older);
      const read = yield* readTask("task-old");
      expect(read?.label).toBe("a | b");
      expect(read?.herd).toBeUndefined();
    }),
  ));

test("a Run's pane is the terminal of the first agent asked for that core still has", () =>
  runEffect(
    Effect.gen(function* () {
      const sessions = [{ herd: null, herdr: new Herdr(rig.pluginEnv()) }];
      const impl = yield* rig.addAgent("impl-1");
      const review = yield* rig.addAgent("review-1");
      const absent = registered("impl-2", "missing");
      const builder = registered("impl-1", impl);
      const reviewer = registered("review-1", review);

      expect(yield* focusPane(sessions, [absent, reviewer, builder])).toEqual({
        session: null,
        workspace: "review-1",
        tab: null,
        pane: review,
        agent: "review-1",
        core: review,
      });
      expect((yield* focusPane(sessions, [builder]))?.core).toBe(impl);
      expect(yield* focusPane(sessions, [absent])).toBeNull();
      expect(
        yield* focusPane(sessions, [
          { ...builder, incarnation: { terminalId: "old", agentSession: null, backend: "core" } },
        ]),
      ).toBeNull();
    }),
  ));

test("Go to pane on a Run whose builder work moved on opens the live builder's pane, and delivery's once it takes over", () =>
  runEffect(
    Effect.gen(function* () {
      const sessions = [{ herd: null, herdr: new Herdr(rig.pluginEnv()) }];
      const first = registered("build-r1", "ended-1");
      const second = yield* rig.addAgent("build-02-r1");
      // WARNING: newest first, as the host asks.
      expect((yield* focusPane(sessions, [registered("build-02-r1", second), first]))?.core).toBe(
        second,
      );
      const deliver = yield* rig.addAgent("deliver-r1");
      expect(
        (yield* focusPane(sessions, [
          registered("deliver-r1", deliver),
          registered("build-02-r1", "ended-2"),
          first,
        ]))?.core,
      ).toBe(deliver);
    }),
  ));

test("a core that does not answer gives no roster rather than an empty one, and no pane to go to", () =>
  runEffect(
    Effect.gen(function* () {
      const terminal = yield* rig.addAgent("impl-1");
      const sessions = [
        { herd: null, herdr: new Herdr(rig.pluginEnv({ HC_SOCKET: `${rig.root}/gone.sock` })) },
      ];

      expect(Exit.isFailure(yield* Effect.exit(agentsIn(sessions)))).toBe(true);
      expect(yield* focusPane(sessions, [registered("impl-1", terminal)])).toBeNull();
    }),
  ));
