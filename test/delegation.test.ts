import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Deferred, Effect, Fiber, Layer, Result } from "effect";
import * as SqliteClient from "@effect/sql-sqlite-bun/SqliteClient";
import * as Reactivity from "effect/reactivity/Reactivity";
import { runRecordsLayer } from "../src/run-records";
import { storeLayer } from "../src/store";
import { MAX_CONCURRENT_DELEGATIONS, MAX_DELEGATION_DEPTH } from "../src/collaboration-model";
import { Collaboration, collaborationLayer } from "../src/collaboration";
import type {
  DelegationHooks,
  DeliveryOutcome,
  SpawnHelperInput,
  ThreadDeliverer,
} from "../src/collaboration";
import { runEffect } from "./support/effect";

interface RecordedDelivery {
  readonly target: string;
  readonly text: string;
  readonly request: string;
  readonly thread: string;
}

const makeDelegationTestLayer = (
  deliveries: Array<RecordedDelivery>,
  spawned: Array<SpawnHelperInput & { readonly runId: string }>,
  tornDown: Array<string>,
  options?: {
    readonly deliver?: (opts: {
      readonly target: string;
      readonly text: string;
      readonly request: string;
      readonly thread: string;
    }) => Effect.Effect<DeliveryOutcome>;
    readonly spawnGate?: Deferred.Deferred<void>;
    readonly onSpawn?: (input: SpawnHelperInput) => Effect.Effect<void>;
  },
) => {
  const sqlite = Layer.orDie(SqliteClient.layer({ filename: ":memory:" }));
  let counter = 0;
  const deliverer: ThreadDeliverer = {
    deliver: (opts) =>
      Effect.gen(function* () {
        deliveries.push({
          target: opts.target,
          text: opts.text,
          request: opts.request,
          thread: opts.thread,
        });
        if (options?.deliver !== undefined) {
          return yield* options.deliver(opts);
        }
        return {
          delivered: true,
          resolvedTarget: opts.target,
          ...(opts.target === "human" && { decision: `dec-${deliveries.length}` }),
        };
      }),
  };
  const delegation: DelegationHooks = {
    spawnHelper: (input) =>
      Effect.gen(function* () {
        if (options?.onSpawn !== undefined) {
          yield* options.onSpawn(input);
        }
        counter += 1;
        const runId = `run-helper-${counter}`;
        spawned.push({ ...input, runId });
        if (options?.spawnGate !== undefined) {
          yield* Deferred.succeed(options.spawnGate, undefined);
        }
        return {
          runId,
          worktreePath: input.mode === "isolated-worktree" ? `/tmp/wt-${runId}` : null,
          teardown: Effect.sync(() => {
            tornDown.push(runId);
          }),
        };
      }),
    closeHelper: (runId) =>
      Effect.sync(() => {
        tornDown.push(`close:${runId}`);
      }),
  };
  return collaborationLayer(deliverer, { delegation }).pipe(
    Layer.provideMerge(runRecordsLayer),
    Layer.provideMerge(storeLayer()),
    Layer.provideMerge(sqlite),
    Layer.provideMerge(Reactivity.layer),
  );
};

test("delegate spawns read-only (default) and isolated-worktree helpers linked to new or existing Threads", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const spawned: Array<SpawnHelperInput & { readonly runId: string }> = [];
      const tornDown: Array<string> = [];
      const layer = makeDelegationTestLayer(deliveries, spawned, tornDown);

      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const parentActor = {
          origin: "agent",
          name: "run-parent-build-r1",
          run: "run-parent",
          agent: "run-parent-build-r1",
        };

        const first = yield* collab.delegate(
          {
            goal: "Inspect auth token parsing",
            task: "task-1",
            project: "proj-1",
          },
          { request: "req-del-1", actor: parentActor },
        );
        expect(first.status).toBe("delegated");
        if (first.status !== "delegated") {
          return;
        }
        expect(first.mode).toBe("read-only");
        expect(first.depth).toBe(1);
        expect(first.runId).toBe("run-helper-1");
        expect(spawned[0]?.mode).toBe("read-only");
        expect(first.worktree).toBeUndefined();

        const second = yield* collab.delegate(
          {
            goal: "Patch test helper in isolated worktree",
            mode: "isolated-worktree",
            model: "claude-sonnet-4-6",
            thread: first.thread,
            task: "task-1",
            project: "proj-1",
          },
          { request: "req-del-2", actor: parentActor },
        );
        expect(second.status).toBe("delegated");
        if (second.status !== "delegated") {
          return;
        }
        expect(second.thread).toBe(first.thread);
        expect(second.mode).toBe("isolated-worktree");
        expect(second.model).toBe("claude-sonnet-4-6");
        expect(second.worktree).toBe("/tmp/wt-run-helper-2");
        expect(spawned[1]?.model).toBe("claude-sonnet-4-6");

        const listed = yield* collab.threads({ thread: first.thread });
        expect(listed.threads).toHaveLength(1);
        expect(listed.threads[0]!.messages.length).toBeGreaterThanOrEqual(2);
      }).pipe(Effect.provide(layer));
    }),
  ));

test("helper can ask clarifying follow-ups on the shared Thread, then deliver its final report via collie_reply and auto-close", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const spawned: Array<SpawnHelperInput & { readonly runId: string }> = [];
      const tornDown: Array<string> = [];
      const layer = makeDelegationTestLayer(deliveries, spawned, tornDown);

      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const parentActor = {
          origin: "agent",
          name: "run-parent-build-r1",
          run: "run-parent",
          agent: "run-parent-build-r1",
        };
        const delegated = yield* collab.delegate(
          {
            goal: "Audit rate limiter",
            task: "task-qa",
            project: "proj-1",
          },
          { request: "req-qa-del", actor: parentActor },
        );
        expect(delegated.status).toBe("delegated");
        if (delegated.status !== "delegated") {
          return;
        }
        const helperActor = {
          origin: "agent",
          name: `${delegated.runId}-helper-r1`,
          run: delegated.runId,
          agent: `${delegated.runId}-helper-r1`,
        };

        const askResult = yield* collab.ask(
          {
            to: "run:run-parent",
            question: "Should I check burst window too?",
            thread: delegated.thread,
            waitSeconds: 0,
          },
          { request: "req-qa-ask", actor: helperActor },
        );
        expect(askResult.status).toBe("waiting");
        expect(tornDown).toEqual([]);

        yield* collab.reply(
          {
            thread: delegated.thread,
            answer: "Yes, include burst window.",
          },
          { request: "req-qa-parent-reply", actor: parentActor },
        );
        expect(tornDown).toEqual([]);

        const finalReply = yield* collab.reply(
          {
            thread: delegated.thread,
            answer: "Final report: burst window uses token bucket at src/rate.ts:42.",
          },
          { request: "req-qa-helper-report", actor: helperActor },
        );
        expect(finalReply.thread).toBe(delegated.thread);
        expect(tornDown).toContain(delegated.runId);
        expect(
          Arr.some(
            deliveries,
            (d) =>
              d.target === "run:run-parent:run-parent-build-r1" &&
              Str.includes("Final report: burst window uses token bucket")(d.text),
          ),
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  ));

test("parent settlement recursively tears down all active child helpers via Effect Scope", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const spawned: Array<SpawnHelperInput & { readonly runId: string }> = [];
      const tornDown: Array<string> = [];
      const layer = makeDelegationTestLayer(deliveries, spawned, tornDown);

      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const parentActor = {
          origin: "agent",
          name: "run-parent-build-r1",
          run: "run-parent",
          agent: "run-parent-build-r1",
        };
        const h1 = yield* collab.delegate(
          { goal: "Depth 1 helper", task: "task-td", project: "proj-1" },
          { request: "req-td-1", actor: parentActor },
        );
        expect(h1.status).toBe("delegated");
        if (h1.status !== "delegated") {
          return;
        }
        const h2 = yield* collab.delegate(
          { goal: "Depth 2 helper", task: "task-td", project: "proj-1", thread: h1.thread },
          {
            request: "req-td-2",
            actor: {
              origin: "agent",
              name: `${h1.runId}-helper-r1`,
              run: h1.runId,
              agent: `${h1.runId}-helper-r1`,
            },
          },
        );
        expect(h2.status).toBe("delegated");
        if (h2.status !== "delegated") {
          return;
        }

        yield* collab.onRunSettled("run-parent");
        expect(tornDown).toContain(h1.runId);
        expect(tornDown).toContain(h2.runId);
      }).pipe(Effect.provide(layer));
    }),
  ));

test("guardrails enforce maxConcurrent = 4 per Task (returning DelegationConcurrencyLimit) and maxDepth = 2 (escalating to human)", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const spawned: Array<SpawnHelperInput & { readonly runId: string }> = [];
      const tornDown: Array<string> = [];
      const layer = makeDelegationTestLayer(deliveries, spawned, tornDown);

      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const parentActor = {
          origin: "agent",
          name: "run-parent-build-r1",
          run: "run-parent",
          agent: "run-parent-build-r1",
        };

        const activeIds: Array<string> = [];
        for (let i = 1; i <= MAX_CONCURRENT_DELEGATIONS; i++) {
          const res = yield* collab.delegate(
            { goal: `Helper ${i}`, task: "task-cap", project: "proj-1" },
            { request: `req-cap-${i}`, actor: parentActor },
          );
          expect(res.status).toBe("delegated");
          if (res.status === "delegated") {
            activeIds.push(res.runId);
          }
        }

        const overflow = yield* collab
          .delegate(
            { goal: "Helper 5", task: "task-cap", project: "proj-1" },
            { request: "req-cap-5", actor: parentActor },
          )
          .pipe(Effect.result);
        expect(Result.isFailure(overflow)).toBe(true);
        if (Result.isFailure(overflow)) {
          expect(overflow.failure._tag).toBe("DelegationConcurrencyLimit");
        }

        const otherTask = yield* collab.delegate(
          { goal: "Helper on other task", task: "task-other", project: "proj-1" },
          { request: "req-cap-other", actor: parentActor },
        );
        expect(otherTask.status).toBe("delegated");

        yield* collab.onRunSettled(activeIds[0]!);
        const afterFree = yield* collab.delegate(
          { goal: "Helper after slot freed", task: "task-cap", project: "proj-1" },
          { request: "req-cap-6", actor: parentActor },
        );
        expect(afterFree.status).toBe("delegated");

        const d1 = yield* collab.delegate(
          { goal: "Depth 1", task: "task-depth", project: "proj-1" },
          { request: "req-depth-1", actor: parentActor },
        );
        expect(d1.status).toBe("delegated");
        if (d1.status !== "delegated") {
          return;
        }
        const d2 = yield* collab.delegate(
          { goal: "Depth 2", task: "task-depth", project: "proj-1", thread: d1.thread },
          {
            request: "req-depth-2",
            actor: {
              origin: "agent",
              name: `${d1.runId}-helper-r1`,
              run: d1.runId,
              agent: `${d1.runId}-helper-r1`,
            },
          },
        );
        expect(d2.status).toBe("delegated");
        if (d2.status !== "delegated") {
          return;
        }
        expect(d2.depth).toBe(MAX_DELEGATION_DEPTH);

        const d3 = yield* collab.delegate(
          { goal: "Depth 3 breach", task: "task-depth", project: "proj-1", thread: d1.thread },
          {
            request: "req-depth-3",
            actor: {
              origin: "agent",
              name: `${d2.runId}-helper-r1`,
              run: d2.runId,
              agent: `${d2.runId}-helper-r1`,
            },
          },
        );
        expect(d3.status).toBe("escalated");
        if (d3.status === "escalated") {
          expect(d3.waitingOn).toBe("human");
          expect(d3.depth).toBe(MAX_DELEGATION_DEPTH + 1);
          expect(d3.limit).toBe(MAX_DELEGATION_DEPTH);
          expect(d3.decision).toBeDefined();
        }
      }).pipe(Effect.provide(layer));
    }),
  ));

test("concurrent delegate calls on the same Task are serialized so maxConcurrent cannot be bypassed", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const spawned: Array<SpawnHelperInput & { readonly runId: string }> = [];
      const tornDown: Array<string> = [];
      const layer = makeDelegationTestLayer(deliveries, spawned, tornDown, {
        onSpawn: () => Effect.yieldNow,
      });

      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const parentActor = {
          origin: "agent",
          name: "run-parent-build-r1",
          run: "run-parent",
          agent: "run-parent-build-r1",
        };
        const fibers = yield* Effect.forEach(
          Arr.makeBy(6, (i) => i + 1),
          (i) =>
            Effect.forkChild(
              collab
                .delegate(
                  { goal: `Concurrent ${i}`, task: "task-race", project: "proj-1" },
                  { request: `req-race-${i}`, actor: parentActor },
                )
                .pipe(Effect.result),
            ),
        );
        const results = yield* Effect.forEach(fibers, Fiber.join);
        const succeeded = Arr.filter(results, Result.isSuccess);
        const failed = Arr.filter(results, Result.isFailure);
        expect(succeeded).toHaveLength(MAX_CONCURRENT_DELEGATIONS);
        expect(failed).toHaveLength(2);
        for (const f of failed) {
          expect(f.failure._tag).toBe("DelegationConcurrencyLimit");
        }
      }).pipe(Effect.provide(layer));
    }),
  ));

test("helper replying to an open question addressed to it (from child helper or parent) answers that question without closing itself", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const spawned: Array<SpawnHelperInput & { readonly runId: string }> = [];
      const tornDown: Array<string> = [];
      const layer = makeDelegationTestLayer(deliveries, spawned, tornDown);

      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const rootActor = {
          origin: "agent",
          name: "run-root-build-r1",
          run: "run-root",
          agent: "run-root-build-r1",
        };
        const h1 = yield* collab.delegate(
          { goal: "Coordinate audit", task: "task-mid-reply", project: "proj-1" },
          { request: "req-mr-h1", actor: rootActor },
        );
        expect(h1.status).toBe("delegated");
        if (h1.status !== "delegated") {
          return;
        }
        const h1Actor = {
          origin: "agent",
          name: `${h1.runId}-helper-r1`,
          run: h1.runId,
          agent: `${h1.runId}-helper-r1`,
        };
        const h2 = yield* collab.delegate(
          {
            goal: "Check sub-module",
            task: "task-mid-reply",
            project: "proj-1",
            thread: h1.thread,
          },
          { request: "req-mr-h2", actor: h1Actor },
        );
        expect(h2.status).toBe("delegated");
        if (h2.status !== "delegated") {
          return;
        }
        const h2Actor = {
          origin: "agent",
          name: `${h2.runId}-helper-r1`,
          run: h2.runId,
          agent: `${h2.runId}-helper-r1`,
        };

        const h2Ask = yield* collab.ask(
          {
            to: `run:${h1.runId}`,
            question: "Which sub-module should I check?",
            thread: h1.thread,
            waitSeconds: 0,
          },
          { request: "req-mr-h2-ask", actor: h2Actor },
        );
        expect(h2Ask.status).toBe("waiting");

        yield* collab.reply(
          { thread: h1.thread, answer: "Check src/collaboration.ts." },
          { request: "req-mr-h1-answer-h2", actor: h1Actor },
        );
        expect(tornDown).toEqual([]);
        expect(
          Arr.some(
            deliveries,
            (d) =>
              d.target === `run:${h2.runId}:${h2Actor.agent}` &&
              Str.includes("Check src/collaboration.ts.")(d.text),
          ),
        ).toBe(true);
        expect(
          Arr.some(
            deliveries,
            (d) =>
              d.target === `run:${rootActor.run}:${rootActor.agent}` &&
              Str.includes("Check src/collaboration.ts.")(d.text),
          ),
        ).toBe(false);

        yield* collab.reply(
          { thread: h1.thread, answer: "Sub-module looks clean." },
          { request: "req-mr-h2-report", actor: h2Actor },
        );
        expect(tornDown).toEqual([h2.runId]);

        const statusAsk = yield* collab.ask(
          {
            to: `run:${h1.runId}`,
            question: "Any blockers?",
            thread: h1.thread,
            waitSeconds: 0,
          },
          { request: "req-mr-parent-ask", actor: rootActor },
        );
        expect(statusAsk.status).toBe("waiting");

        yield* collab.reply(
          { thread: h1.thread, answer: "No blockers, finishing summary." },
          { request: "req-mr-h1-status", actor: h1Actor },
        );
        expect(tornDown).toEqual([h2.runId]);

        yield* collab.reply(
          { thread: h1.thread, answer: "Final audit report: all clear." },
          { request: "req-mr-h1-final", actor: h1Actor },
        );
        expect(tornDown).toEqual([h2.runId, h1.runId]);
        expect(
          Arr.some(
            deliveries,
            (d) =>
              d.target === `run:${rootActor.run}:${rootActor.agent}` &&
              Str.includes("Final audit report: all clear.")(d.text),
          ),
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  ));

test("delegate retries with the same request_id return the recorded delegation without spawning a duplicate", () =>
  runEffect(
    Effect.gen(function* () {
      const deliveries: Array<RecordedDelivery> = [];
      const spawned: Array<SpawnHelperInput & { readonly runId: string }> = [];
      const tornDown: Array<string> = [];
      const layer = makeDelegationTestLayer(deliveries, spawned, tornDown);

      yield* Effect.gen(function* () {
        const collab = yield* Collaboration;
        const parentActor = {
          origin: "agent",
          name: "run-parent-build-r1",
          run: "run-parent",
          agent: "run-parent-build-r1",
        };
        const first = yield* collab.delegate(
          { goal: "Inspect auth module", task: "task-idem", project: "proj-1" },
          { request: "req-idem-1", actor: parentActor },
        );
        const retry = yield* collab.delegate(
          { goal: "Inspect auth module", task: "task-idem", project: "proj-1" },
          { request: "req-idem-1", actor: parentActor },
        );
        expect(retry).toEqual(first);
        expect(spawned).toHaveLength(1);

        const conflict = yield* collab
          .delegate(
            { goal: "Different goal", task: "task-idem", project: "proj-1" },
            { request: "req-idem-1", actor: parentActor },
          )
          .pipe(Effect.result);
        expect(Result.isFailure(conflict)).toBe(true);
        if (Result.isFailure(conflict)) {
          expect(conflict.failure._tag).toBe("ThreadConflict");
        }

        if (first.status !== "delegated") {
          return;
        }
        const withThread1 = yield* collab.delegate(
          {
            goal: "Follow-up helper",
            task: "task-idem",
            project: "proj-1",
            thread: first.thread,
          },
          { request: "req-idem-2", actor: parentActor },
        );
        const withThread2 = yield* collab.delegate(
          {
            goal: "Follow-up helper",
            task: "task-idem",
            project: "proj-1",
            thread: first.thread,
          },
          { request: "req-idem-2", actor: parentActor },
        );
        expect(withThread2).toEqual(withThread1);
        expect(spawned).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    }),
  ));
