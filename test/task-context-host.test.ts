import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Schema, Tracer } from "effect";
import { TestClock } from "effect/testing";
import { act as desktopAct } from "../desktop/src/bun/machine";
import { TaskView } from "../src/board-model";
import { frontDoor, socketOf } from "../src/host";
import { editSpec, pinOf } from "../src/task-context";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";
import { recordsAt } from "./support/records";
import { FIRST_SPEC, SECOND_RATIONALE, SECOND_SPEC } from "./task-context.fixture";
import { runEffect } from "./support/effect";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";
import { CardRows } from "../src/card-rows";
import { Registry } from "../src/engine";
import { Store } from "../src/store";
import { fixtures } from "./support/host";

const plantPlan = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${dir}/issues`, { recursive: true });
    yield* fs.writeFileString(
      `${dir}/SPEC.md`,
      "# Handle duplicate refunds\n\n## Objective\n\nRefund once, even at the same time.\n\n## Done when\n\nTwo refunds leave one refund.\n",
    );
    yield* fs.writeFileString(
      `${dir}/issues/03-concurrent.md`,
      "# Refund two concurrent requests\n\n**Blocked by:** none\n**Repo:** .\n\n## Acceptance criteria\n\n- [ ] Two requests arriving together refund once.\n\n## After merge\n\n- Watch the refund ledger.\n",
    );
    yield* fs.writeFileString(
      `${dir}/issues/04-retry.md`,
      "# Refund a retry once\n\n**Blocked by:** 03\n**Repo:** .\n\n## Acceptance criteria\n\n- [ ] A retried request refunds once.\n",
    );
  });

const FIRST_CRITERION = "A second refund of one order refunds once.";
const HISTORY_CRITERION = "The history lists one refund.";

test("the Task context lists every current criterion with the human and agent who ticked it", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig);
      yield* rig.startCore();
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const human = yield* host.door;
          yield* human.declare({ frontDoor: "desktop" });
          const [made] = yield* human.act({
            request: "new-refunds-task",
            actions: [{ kind: "create_task", instruction: "Handle duplicate refunds" }],
          });
          const task = made?.task ?? "";
          const registry = yield* Registry;
          const { runId: reviewerRun } = yield* registry.start({
            generation: yield* registry.load(`${fixtures}/asks.workflow.ts`),
            request: "start-refund-reviewer",
            project: rig.projectDir,
            input: { goal: "review refunds" },
            text: {},
            task,
          });
          const agent = yield* host.door;
          yield* agent.declare({
            frontDoor: "agent",
            stamp: "stamp",
            from: {
              run: reviewerRun,
              agent: "refund-reviewer",
              machine: { installation: "peer", name: "peer" },
            },
          });
          const amend = (expected: number, text: string) =>
            editSpec({ task, text, actor: "Desktop", expected });
          const tick = (
            door: typeof human,
            request: string,
            ticket: string,
            criterion: string,
            ticked: boolean,
          ) =>
            door.act({
              request,
              actions: [{ kind: "criterion_tick", task, ticket, criterion, ticked }],
            });
          expect((yield* amend(0, SECOND_SPEC)).applied).toBe(true);
          const checkRefund = desktopAct(
            { machine: { profile: "local", name: "test-machine" }, desktop: human },
            "check-refund",
            { _tag: "CriterionTick", task, ticket: "1", criterion: FIRST_CRITERION, ticked: true },
          );
          yield* checkRefund;
          expect(
            (yield* tick(agent, "check-history", "2", HISTORY_CRITERION, true))[0],
          ).toMatchObject({ state: "applied" });

          const read = yield* human.taskContext({ task });
          expect(read?.criteria).toEqual([
            {
              ticket: "1",
              criterion: FIRST_CRITERION,
              tick: {
                ticked: true,
                by: { name: "Desktop", origin: "desktop" },
                at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
              },
            },
            {
              ticket: "2",
              criterion: HISTORY_CRITERION,
              tick: {
                ticked: true,
                by: { name: "refund-reviewer", origin: "agent" },
                at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
              },
            },
            { ticket: "3", criterion: "Two requests arriving together refund once." },
          ]);

          expect(
            (yield* tick(agent, "uncheck-refund", "1", FIRST_CRITERION, false))[0]?.state,
          ).toBe("applied");
          yield* checkRefund;
          expect((yield* human.taskContext({ task }))?.criteria?.[0]?.tick).toMatchObject({
            ticked: false,
            by: { name: "refund-reviewer", origin: "agent" },
          });

          const revisedWords = "The order history lists one refund.";
          const revised = Str.replace(HISTORY_CRITERION, revisedWords)(SECOND_SPEC);
          expect((yield* tick(human, "premature-history", "2", revisedWords, true))[0]?.state).toBe(
            "failed",
          );
          expect((yield* tick(human, "wrong-ticket", "1", HISTORY_CRITERION, true))[0]?.state).toBe(
            "failed",
          );
          expect((yield* amend(1, revised)).applied).toBe(true);
          expect((yield* human.taskContext({ task, revision: 1 }))?.criteria?.[1]).toEqual({
            ticket: "2",
            criterion: revisedWords,
          });
          expect((yield* tick(human, "premature-history", "2", revisedWords, true))[0]?.state).toBe(
            "failed",
          );

          const reformatted = "THE ORDER    HISTORY LISTS ONE REFUND.";
          expect(
            (yield* tick(human, "check-revised-history", "2", reformatted, true))[0]?.state,
          ).toBe("applied");
          expect((yield* amend(2, Str.replace(revisedWords, reformatted)(revised))).applied).toBe(
            true,
          );
          expect((yield* human.taskContext({ task }))?.criteria?.[1]).toMatchObject({
            ticket: "2",
            criterion: reformatted,
            tick: { ticked: true, by: { name: "Desktop", origin: "desktop" } },
          });
        }),
      );
    }),
  ));

test("the Task context stops reading archived Runs at the newest plan and omits criteria without one", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig);
      yield* rig.startCore();
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      let views = 0;
      const tracer = Tracer.make({
        span: (options) => {
          if (options.name === "Engine.viewOf") {
            views += 1;
          }
          return new Tracer.NativeSpan(options);
        },
      });
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const door = yield* host.door;
          const [made] = yield* door.act({
            request: "plan-refunds-task",
            actions: [{ kind: "create_task", instruction: "Handle duplicate refunds" }],
          });
          const task = made?.task ?? "";
          const store = yield* Store;
          const clock = yield* TestClock.make();
          const admit = (run: string) =>
            store
              .admit({
                request: `admit-${run}`,
                run,
                workflow: "plain",
                project: rig.projectDir,
                input: {},
                provenance: {},
                options: {},
                generation: "plain-1",
                execution: run,
                task,
                parent: null,
              })
              .pipe(Effect.provideService(Clock.Clock, clock));
          yield* admit("run-empty");
          expect(yield* door.taskContext({ task })).not.toHaveProperty("criteria");

          yield* plantPlan(`${host.dir()}/runs/run-empty/plan`);
          yield* (yield* FileSystem.FileSystem).writeFileString(
            `${host.dir()}/runs/run-empty/plan/issues/03-concurrent.md`,
            "# Older plan\n\n- [ ] An older criterion.\n",
          );
          yield* clock.setTime(1);
          yield* admit("run-refunds-plan");
          yield* plantPlan(`${host.dir()}/runs/run-refunds-plan/plan`);
          yield* clock.setTime(2);
          yield* admit("run-newest-without-plan");
          yield* CardRows.use((rows) => rows.write([], [], [{ task, at: 3 }]));
          views = 0;
          expect((yield* door.taskContext({ task }))?.criteria).toEqual([
            { ticket: "3", criterion: "Two requests arriving together refund once." },
            { ticket: "4", criterion: "A retried request refunds once." },
          ]);
          expect(views).toBe(2);
          const [checked] = yield* door.act({
            request: "check-plan-retry",
            actions: [
              {
                kind: "criterion_tick",
                task,
                ticket: "4",
                criterion: "A retried request refunds once.",
                ticked: true,
              },
            ],
          });
          expect(checked?.state).toBe("applied");
          expect((yield* door.taskContext({ task }))?.criteria?.[1]?.tick?.ticked).toBe(true);
        }).pipe(Effect.withTracer(tracer)),
      );
    }),
  ));

test("a comment on a queued Task is still its Activity when the first Run starts, and that Run's hand-over names it", () =>
  proves(
    "collie-task-context-",
    (world) =>
      Effect.gen(function* () {
        yield* collie(world, ["board"]);
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const [made] = yield* door.act({
          actions: [{ kind: "create_task" as const, instruction: "Refund duplicate charges" }],
          request: "create-1",
        });
        const task = made?.task ?? "";
        expect(task).not.toBe("");

        const [posted] = yield* door.act({
          actions: [
            {
              kind: "task_post" as const,
              task,
              text: "Refund the duplicate, not the original.",
            },
          ],
          request: "post-1",
        });
        expect(posted?.state).toBe("applied");

        const queued = yield* door.taskContext({ task });
        expect(Arr.map(queued?.activity.posts ?? [], (one) => one.text)).toEqual([
          "Refund the duplicate, not the original.",
        ]);
        expect(queued?.activity.posts[0]?.actor.kind).toBe("human");
        expect(queued?.revisions).toEqual([]);
        expect(queued?.instruction).toBe("Refund duplicate charges");

        const [edited] = yield* door.act({
          actions: [
            {
              kind: "task_edit_spec" as const,
              task,
              text: FIRST_SPEC,
              base_revision: 0,
              rationale: "From the operator's one sentence.",
            },
          ],
          request: "edit-1",
        });
        expect(edited?.state).toBe("applied");

        const stale = yield* door.act({
          actions: [
            {
              kind: "task_edit_spec" as const,
              task,
              text: SECOND_SPEC,
              base_revision: 0,
              rationale: SECOND_RATIONALE,
            },
          ],
          request: "edit-2",
        });
        expect(stale[0]?.state).toBe("failed");
        expect(stale[0]?.note).toContain("revision 1");

        const compared = yield* door.taskContext({ task });
        expect(compared?.current?.objective).toBe("Refund a duplicate charge once per order.");
        expect(Arr.map(compared?.current?.tickets ?? [], (one) => one.id)).toEqual(["1", "2"]);
        expect(Arr.map(compared?.activity.posts ?? [], (one) => one.kind)).toContain("amended");

        const started = yield* door.start({
          project: world.project,
          id: "plain",
          request: "start-1",
          input: { note: "refund" },
          task,
        });
        expect(started.runId).not.toBe("");

        const after = yield* door.taskContext({ task });
        expect(Arr.map(after?.activity.posts ?? [], (one) => one.kind)).toContain("run_started");
        expect(Arr.map(after?.activity.posts ?? [], (one) => one.text)).toContain(
          "Refund the duplicate, not the original.",
        );

        const pin = yield* Effect.provide(pinOf(started.runId), recordsAt(world.state));
        expect(pin?.revision).toBe(1);
        expect(pin?.briefing).toContain("Refund the duplicate, not the original.");
        expect(pin?.briefing).toContain(
          "A repeated refund request leaves the order refunded once.",
        );

        const plan = `${world.state}/runs/${started.runId}/plan`;
        yield* plantPlan(plan);
        const [adopted] = yield* door.act({
          actions: [
            {
              kind: "task_adopt_plan" as const,
              task,
              run: started.runId,
              rationale: "Two refunds can arrive at once.",
            },
          ],
          request: "adopt-1",
        });
        expect(adopted?.state).toBe("applied");

        const two = yield* door.taskContext({ task, compare: { from: 1, to: 2 } });
        expect(two?.current?.revision).toBe(2);
        expect(Arr.map(two?.current?.tickets ?? [], (one) => one.id)).toEqual(["3", "4"]);
        expect(Arr.map(two?.revisions[0]?.tickets ?? [], (one) => one.id)).toEqual(["1", "2"]);
        expect(Arr.map(two?.comparison?.addedTickets ?? [], (one) => one.id)).toEqual(["3", "4"]);
        expect(two?.comparison?.addedTickets[1]?.blockedBy).toEqual(["3"]);
        expect(Arr.map(two?.current?.tickets ?? [], (one) => one.repo)).toEqual([".", "."]);
        expect(two?.comparison?.rationale).toBe("Two refunds can arrive at once.");

        const second = yield* door.start({
          project: world.project,
          id: "plain",
          request: "start-2",
          input: { note: "again" },
          task,
        });
        const secondPin = yield* Effect.provide(pinOf(second.runId), recordsAt(world.state));
        expect(secondPin?.revision).toBe(2);
        expect(secondPin?.revision).not.toBe(pin?.revision);
        expect(
          (yield* Effect.provide(pinOf(started.runId), recordsAt(world.state)))?.briefing,
        ).toBe(pin?.briefing);
      }),
    ["plain.workflow.ts"],
  ));

const Board = Schema.Struct({ tasks: Schema.Array(TaskView) });
const markOf = (world: World, task: string) =>
  collie(world, ["board"]).pipe(
    Effect.flatMap(({ envelope }) => Schema.decodeUnknownEffect(Board)(envelope.data)),
    Effect.map((board) => Arr.findFirst(board.tasks, (one) => one.id === task)),
    Effect.map((card) => (card._tag === "Some" ? (card.value.contextSeq ?? 0) : -1)),
    Effect.orDie,
  );

test("an amendment and a post from the CLI move the Task's card, and its Activity reads them in order", () =>
  proves(
    "collie-task-live-",
    (world) =>
      Effect.gen(function* () {
        const { task } = yield* collie(world, [
          "task",
          "create",
          "--instruction",
          "Refund once",
        ]).pipe(
          Effect.flatMap(({ envelope }) =>
            Schema.decodeUnknownEffect(Schema.Struct({ task: Schema.String }))(envelope.data),
          ),
          Effect.orDie,
        );
        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        yield* door.start({
          project: world.project,
          id: "plain",
          request: "start-1",
          input: { note: "refund" },
          task,
        });
        const started = yield* markOf(world, task);
        expect(started).toBeGreaterThan(0);

        const spec = `${world.project}/SPEC.md`;
        yield* (yield* FileSystem.FileSystem).writeFileString(spec, FIRST_SPEC);
        const amended = yield* collie(world, [
          "task",
          "amend",
          "--task",
          task,
          "--spec",
          spec,
          "--base",
          "0",
          "--rationale",
          "From the operator's one sentence.",
        ]);
        expect(amended.envelope.ok).toBe(true);
        const afterAmend = yield* markOf(world, task);
        expect(afterAmend).toBeGreaterThan(started);

        const posted = yield* collie(world, [
          "task",
          "post",
          "--task",
          task,
          "--text",
          "Refund the duplicate.",
        ]);
        expect(posted.envelope.ok).toBe(true);
        expect(yield* markOf(world, task)).toBeGreaterThan(afterAmend);

        const stale = yield* collie(world, [
          "task",
          "amend",
          "--task",
          task,
          "--spec",
          spec,
          "--base",
          "0",
        ]);
        expect(stale.envelope.ok).toBe(false);

        const read = yield* door.taskContext({ task });
        expect(read?.current?.objective).toBe("Refund a duplicate charge once per order.");
        expect(Arr.map(read?.activity.posts ?? [], (one) => one.kind)).toEqual([
          "run_started",
          "amended",
          "comment",
        ]);
        expect(read?.activity.posts.at(-1)?.text).toBe("Refund the duplicate.");
      }),
    ["plain.workflow.ts"],
  ));
