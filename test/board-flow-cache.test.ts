import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem } from "effect";
import { TestClock } from "effect/testing";
import { buildBoard, keptMemoSizes } from "../src/board";
import type { KeptCards } from "../src/board";
import type { Flow, OfferView } from "../src/board-model";
import { RunRecords } from "../src/run-records";
import type { RunRecordsApi } from "../src/run-records";
import { appendStepLine } from "../src/steps";
import type { RunFacts } from "../src/runs";
import { epochMs } from "../src/time";
import { runEffect } from "./support/effect";
import { madeRun } from "./support/records";
import { board, scratch, TASK } from "./board.test-utils";

const stepMeta = {
  id: "build",
  title: "Build",
  kind: "agent" as const,
  description: "Build the slice",
  role: "implementer",
  produces: null,
};

const makeOffer = (runId: string) =>
  ({
    id: "follow",
    title: "Follow up",
    kind: "follow-up",
    primary: true,
    unavailable: null,
    run: runId,
    workflow: "implement",
    arguments: null,
    takesOver: false,
  }) satisfies OfferView;

const samplesFor = (minutes: number) =>
  Arr.map([1, 2, 3], () => ({
    workflow: "implement",
    step: "build",
    ms: minutes * 60_000,
  }));

test("flowKey invalidates when requested runs, usual step times, non-repo children, or offerOwner change", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseRecords = yield* RunRecords;
      let stepSamples: ReadonlyArray<{ workflow: string; step: string; ms: number }> = [];
      const records: RunRecordsApi = {
        ...baseRecords,
        stepSamples: Effect.sync(() => stepSamples),
      };
      const { dir, env } = yield* scratch();
      yield* fs.writeFileString(`${dir}/installation`, "inst-1\n");

      const parent = yield* madeRun(dir, {
        id: "r-parent",
        task: "task-1",
        workflow: "implement",
        created: "2026-09-14T09:00:00Z",
      });
      yield* appendStepLine(parent.dir, {
        at: "2026-09-14T10:00:00Z",
        kind: "enter",
        key: "build",
        step: stepMeta,
        place: null,
      });

      const requestedRunning: RunFacts = yield* madeRun(dir, {
        id: "r-req",
        task: "task-req",
        workflow: "investigate",
        state: "running",
        created: "2026-09-14T10:01:00Z",
        requestedBy: {
          machine: { installation: "inst-1", name: "local" },
          run: parent.id,
          agent: "build",
        },
      });
      const childRunning: RunFacts = yield* madeRun(dir, {
        id: "r-parent.sub",
        parent: parent.id,
        task: null,
        workflow: "review",
        state: "running",
        mr: "https://gitlab.example/org/repo/-/merge_requests/42",
        created: "2026-09-14T10:01:00Z",
      });
      const ownerRunning: RunFacts = yield* madeRun(dir, {
        id: "r-owner",
        task: "task-owner",
        workflow: "plan",
        state: "running",
        created: "2026-09-14T08:50:00Z",
      });

      const cards: KeptCards = { revision: () => 1, kept: new Map() };
      const flows = new Map<string, Flow>();
      const offers = () => Effect.succeed([makeOffer(ownerRunning.id)]);

      yield* Effect.gen(function* () {
        yield* board(env, [parent, requestedRunning, childRunning, ownerRunning], {
          cards,
          flows,
          offers,
          mrStates: new Map([["gitlab.example/org/repo!42", "open"]]),
        });

        const initialFlow = flows.get("task-1")!;
        const parentLane1 = Option.getOrThrow(
          Arr.findFirst(initialFlow.lanes, (lane) => lane.run === parent.id),
        );
        const buildNode1 = Option.getOrThrow(
          Arr.findFirst(parentLane1.nodes, (node) => node.id === "build"),
        );
        expect(buildNode1.usual).toBeNull();
        const reqNode1 = Option.getOrThrow(
          Arr.findFirst(parentLane1.nodes, (node) => node.id === "run:inst-1:r-req"),
        );
        expect(reqNode1.state).toBe("running");

        const requestedDone: RunFacts = {
          ...requestedRunning,
          state: "succeeded",
          finished: "2026-09-14T10:03:00Z",
        };
        cards.kept.clear();
        flows.clear();
        yield* board(env, [parent, requestedDone, childRunning, ownerRunning], {
          cards,
          flows,
          offers,
          mrStates: new Map([["gitlab.example/org/repo!42", "open"]]),
        });
        const parentLane2 = Option.getOrThrow(
          Arr.findFirst(flows.get("task-1")!.lanes, (lane) => lane.run === parent.id),
        );
        const reqNode2 = Option.getOrThrow(
          Arr.findFirst(parentLane2.nodes, (node) => node.id === "run:inst-1:r-req"),
        );
        expect(reqNode2.state).toBe("done");

        stepSamples = samplesFor(10);
        cards.kept.clear();
        flows.clear();
        yield* board(env, [parent, requestedDone, childRunning, ownerRunning], {
          cards,
          flows,
          offers,
          mrStates: new Map([["gitlab.example/org/repo!42", "open"]]),
        });
        const parentLane3 = Option.getOrThrow(
          Arr.findFirst(flows.get("task-1")!.lanes, (lane) => lane.run === parent.id),
        );
        const buildNode3 = Option.getOrThrow(
          Arr.findFirst(parentLane3.nodes, (node) => node.id === "build"),
        );
        expect(buildNode3.usual).toBe(10 * 60_000);

        const childDone: RunFacts = {
          ...childRunning,
          state: "succeeded",
          finished: "2026-09-14T10:04:00Z",
        };
        cards.kept.clear();
        flows.clear();
        yield* board(env, [parent, requestedDone, childDone, ownerRunning], {
          cards,
          flows,
          offers,
          mrStates: new Map([["gitlab.example/org/repo!42", "open"]]),
        });
        const parentLane4a = Option.getOrThrow(
          Arr.findFirst(flows.get("task-1")!.lanes, (lane) => lane.run === parent.id),
        );
        const childNode4a = Option.getOrThrow(
          Arr.findFirst(parentLane4a.nodes, (node) => node.link?.run === childRunning.id),
        );
        expect(childNode4a.state).toBe("done");
        expect(childNode4a.link?.said ?? "").not.toContain("merged");

        cards.kept.clear();
        flows.clear();
        yield* board(env, [parent, requestedDone, childDone, ownerRunning], {
          cards,
          flows,
          offers,
          mrStates: new Map([["gitlab.example/org/repo!42", "merged"]]),
        });
        const parentLane4b = Option.getOrThrow(
          Arr.findFirst(flows.get("task-1")!.lanes, (lane) => lane.run === parent.id),
        );
        const childNode4b = Option.getOrThrow(
          Arr.findFirst(parentLane4b.nodes, (node) => node.link?.run === childRunning.id),
        );
        expect(childNode4b.state).toBe("done");
        expect(childNode4b.link?.said).toContain("merged");
      }).pipe(Effect.provideService(RunRecords, records));
    }),
  ));

test("flowKey invalidates when offerOwner facts change", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, env } = yield* scratch();
      const parent = yield* madeRun(dir, {
        id: "r-settled",
        task: "task-1",
        workflow: "implement",
        state: "succeeded",
        created: "2026-09-14T09:00:00Z",
        finished: "2026-09-14T10:00:00Z",
      });
      yield* fs.makeDirectory(`${parent.dir}/plan/issues`, { recursive: true });
      yield* fs.writeFileString(`${parent.dir}/plan/issues/01-one.md`, "# 1\n");
      const ownerRunning: RunFacts = yield* madeRun(dir, {
        id: "r-owner",
        task: "task-owner",
        workflow: "plan",
        state: "running",
        created: "2026-09-14T08:50:00Z",
      });
      yield* appendStepLine(ownerRunning.dir, {
        at: "2026-09-14T09:00:00Z",
        kind: "enter",
        key: "build",
        step: stepMeta,
        place: null,
      });

      const cards: KeptCards = { revision: () => 1, kept: new Map() };
      const flows = new Map<string, Flow>();
      const offers = () => Effect.succeed([makeOffer(ownerRunning.id)]);

      yield* board(env, [parent, ownerRunning], { cards, flows, offers });
      const ownerLane1 = Option.getOrThrow(
        Arr.findFirst(flows.get("task-1")!.lanes, (lane) => lane.run === ownerRunning.id),
      );
      const ownerNode1 = Option.getOrThrow(
        Arr.findFirst(ownerLane1.nodes, (node) => node.id === "build"),
      );
      expect(ownerNode1.state).toBe("running");

      const ownerDone: RunFacts = {
        ...ownerRunning,
        state: "succeeded",
        finished: "2026-09-14T10:04:00Z",
      };
      cards.kept.clear();
      flows.clear();
      yield* board(env, [parent, ownerDone], { cards, flows, offers });
      const ownerLane2 = Option.getOrThrow(
        Arr.findFirst(flows.get("task-1")!.lanes, (lane) => lane.run === ownerRunning.id),
      );
      const ownerNode2 = Option.getOrThrow(
        Arr.findFirst(ownerLane2.nodes, (node) => node.id === "build"),
      );
      expect(ownerNode2.state).toBe("done");
    }),
  ));

test("flowKey invalidates when waitOf changes for an offerOwner outside runs", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, env } = yield* scratch();
      const parent = yield* madeRun(dir, {
        id: "r-settled",
        task: "task-1",
        workflow: "implement",
        state: "succeeded",
        created: "2026-09-14T09:00:00Z",
        finished: "2026-09-14T10:00:00Z",
      });
      yield* fs.makeDirectory(`${parent.dir}/plan/issues`, { recursive: true });
      yield* fs.writeFileString(`${parent.dir}/plan/issues/01-one.md`, "# 1\n");
      const repoChild: RunFacts = yield* madeRun(dir, {
        id: "r-settled.repo",
        parent: parent.id,
        task: "task-1",
        repo: "org/repo",
        workflow: "implement",
        state: "succeeded",
        created: "2026-09-14T09:10:00Z",
        finished: "2026-09-14T09:50:00Z",
      });
      yield* appendStepLine(repoChild.dir, {
        at: "2026-09-14T09:15:00Z",
        kind: "enter",
        key: "build",
        step: stepMeta,
        place: null,
      });

      const cards: KeptCards = { revision: () => 1, kept: new Map() };
      const flows = new Map<string, Flow>();
      const offers = () => Effect.succeed([makeOffer(repoChild.id)]);

      yield* board(env, [parent, repoChild], { cards, flows, offers });
      const lane1 = Option.getOrThrow(
        Arr.findFirst(flows.get("task-1")!.lanes, (lane) => lane.run === repoChild.id),
      );
      const node1 = Option.getOrThrow(Arr.findFirst(lane1.nodes, (node) => node.id === "build"));
      expect(node1.wait).toBeNull();

      const repoChildWaiting: RunFacts = {
        ...repoChild,
        usage: { account: "Claude", resetsAt: null },
      };
      cards.kept.clear();
      flows.clear();
      yield* board(env, [parent, repoChildWaiting], { cards, flows, offers });
      const lane2 = Option.getOrThrow(
        Arr.findFirst(flows.get("task-1")!.lanes, (lane) => lane.run === repoChild.id),
      );
      const node2 = Option.getOrThrow(Arr.findFirst(lane2.nodes, (node) => node.id === "build"));
      expect(node2.wait).toBe("usage");
    }),
  ));

test("active-flow cache hits re-apply timedFlow so due notices update as now advances", () =>
  runEffect(
    Effect.gen(function* () {
      const baseRecords = yield* RunRecords;
      const records: RunRecordsApi = {
        ...baseRecords,
        stepSamples: Effect.succeed(samplesFor(5)),
      };
      const { dir, env } = yield* scratch();

      const run = yield* madeRun(dir, {
        id: "r-active",
        task: "task-1",
        workflow: "implement",
        created: "2026-09-14T09:55:00Z",
      });
      yield* appendStepLine(run.dir, {
        at: "2026-09-14T10:00:00Z",
        kind: "enter",
        key: "build",
        step: stepMeta,
        place: null,
      });

      const clock = yield* TestClock.make();
      const cards: KeptCards = { revision: () => 1, kept: new Map() };
      const flows = new Map<string, Flow>();

      yield* Effect.gen(function* () {
        yield* clock.setTime(epochMs("2026-09-14T10:05:00Z"));
        yield* board(env, [run], { now: undefined, cards, flows });
        expect(flows.get("task-1")!.notice).toBeNull();

        yield* clock.setTime(epochMs("2026-09-14T10:12:00Z"));
        flows.clear();
        yield* board(env, [run], { now: undefined, cards, flows });
        expect(flows.get("task-1")!.notice).toBe(
          "Build is taking longer than usual: 12 min, usually 5.",
        );
      }).pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(RunRecords, records),
      );
    }),
  ));

test("removing tasks or runs prunes cards.offers, memo.flows, and memo.planIssues", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { dir, env } = yield* scratch();
      const run1 = yield* madeRun(dir, {
        id: "r-1",
        task: "task-1",
        state: "succeeded",
        finished: "2026-09-14T10:00:00Z",
      });
      const run2 = yield* madeRun(dir, {
        id: "r-2",
        task: "task-2",
        state: "succeeded",
        finished: "2026-09-14T10:00:00Z",
      });
      yield* fs.makeDirectory(`${run1.dir}/plan/issues`, { recursive: true });
      yield* fs.writeFileString(`${run1.dir}/plan/issues/01-one.md`, "# 1\n");
      yield* fs.makeDirectory(`${run2.dir}/plan/issues`, { recursive: true });
      yield* fs.writeFileString(`${run2.dir}/plan/issues/01-one.md`, "# 1\n");

      const live = new Map<string, RunFacts>([
        [run1.id, run1],
        [run2.id, run2],
      ]);
      const cards: KeptCards = {
        revision: () => 1,
        kept: new Map(),
        runs: {
          run: (id) => live.get(id),
          children: () => [],
          requested: () => [],
          tasked: (task) =>
            Arr.flatMap([...live.values()], (run) => (run.task === task ? [run.id] : [])),
          live: () => [...live.values()],
        },
      };
      const offers = (runId: string) => Effect.succeed([makeOffer(runId)]);

      yield* buildBoard({
        env,
        tasks: [TASK, { ...TASK, id: "task-2" }],
        registered: [],
        proposals: [],
        mrStates: new Map(),
        now: epochMs("2026-09-14T10:05:00Z"),
        cards,
        offers,
        moved: { all: true, names: new Set() },
      });
      expect(cards.offers?.has("r-1")).toBe(true);
      expect(cards.offers?.has("r-2")).toBe(true);
      expect(keptMemoSizes(cards)).toEqual({ flows: 2, planIssues: 2, offers: 2 });

      live.delete("r-2");
      yield* buildBoard({
        env,
        tasks: [TASK],
        registered: [],
        proposals: [],
        mrStates: new Map(),
        now: epochMs("2026-09-14T10:06:00Z"),
        cards,
        offers,
        moved: { all: false, names: new Set(["task:task-2"]) },
      });
      expect(cards.offers?.has("r-2")).toBe(false);
      expect(cards.offers?.has("r-1")).toBe(true);
      expect(keptMemoSizes(cards)).toEqual({ flows: 1, planIssues: 1, offers: 1 });

      live.delete("r-1");
      yield* buildBoard({
        env,
        tasks: [],
        registered: [],
        proposals: [],
        mrStates: new Map(),
        now: epochMs("2026-09-14T10:07:00Z"),
        cards,
        offers,
        moved: { all: true, names: new Set() },
      });
      expect(keptMemoSizes(cards)).toEqual({ flows: 0, planIssues: 0, offers: 0 });
    }),
  ));
