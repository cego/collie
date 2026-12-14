import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import type { Action } from "../src/actions";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { until } from "./support/host";
import { proves } from "./support/world";
import type { World } from "./support/world";

const SHIPS_HERE = `import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "ships-here",
  title: "Ship from this checkout",
  shipsOnStart: "release",
  output: Schema.String,
  run: () => Effect.succeed("shipped"),
});
`;

type Voice = Parameters<Effect.Success<ReturnType<typeof frontDoor>>["declare"]>[0];

const doorAs = (world: World, voice: Voice) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    yield* door.declare(voice);
    return door;
  });

type Door = Effect.Success<ReturnType<typeof doorAs>>;

const actAs = (door: Door, action: Action, request: string) =>
  door.act({ actions: [action], request }).pipe(Effect.map((done) => done[0]));

test("a Manager is refused, whatever its grants, an answer that ships or is the human's say and a start that ships, while the human gives them", () =>
  proves(
    "collie-manager-locked-",
    (world) =>
      Effect.gen(function* () {
        const client = yield* connect(world.state);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const task =
          (yield* actAs(
            human,
            {
              kind: "create_task",
              instruction: "Ship the refunds fix",
              project,
            },
            "t-1",
          ))?.task ?? "";
        const run = (yield* human.start({
          project: world.project,
          id: "locked-asks",
          request: "start-1",
          input: { work: "refunds" },
          task,
        })).runId;
        const manager = yield* doorAs(world, {
          frontDoor: "agent",
          project: { installation, id: project },
        });
        const asking = (name: string) =>
          until(
            () => client.run({ runId: run }).pipe(Effect.orDie),
            (view) =>
              Arr.some(view?.waiting ?? [], (one) => one.name === name && one.answer === null),
          );
        const answers = (choiceId: string, answer: string, request: string) =>
          actAs(manager, { kind: "answer", run, choiceId, answer }, request);

        yield* asking("marked");
        const lower = yield* answers("marked", "release", "m-0");
        expect(lower?.state).toBe("skipped");
        expect(lower?.note).toContain("ships (merge)");
        const shipping = yield* answers("marked", "Release", "m-1");
        expect(shipping?.state).toBe("skipped");
        expect(shipping?.note).toContain("ships (merge)");
        const theirs = yield* answers("marked", "Shared", "m-2");
        expect(theirs?.state).toBe("skipped");
        expect(theirs?.note).toContain("the human's say");
        expect((yield* answers("marked", "Plain", "m-3"))?.state).toBe("applied");

        yield* asking("go");
        expect((yield* answers("go", "Wait", "m-4"))?.note).toContain("Go to merge");
        const door = yield* manager
          .answer({
            runId: run,
            decision: "go",
            value: "Merge",
            request: "m-5",
          })
          .pipe(
            Effect.match({
              onFailure: (cause) =>
                Predicate.hasProperty(cause, "reason") && Predicate.isString(cause.reason)
                  ? cause.reason
                  : "refused without a reason",
              onSuccess: () => null,
            }),
          );
        expect(door).toContain("Go to merge");
        yield* human.answer({
          runId: run,
          decision: "go",
          value: "Merge",
          request: "h-1",
        });

        yield* asking("say");
        expect((yield* answers("say", "No", "m-6"))?.state).toBe("skipped");
        yield* human.answer({
          runId: run,
          decision: "say",
          value: "Yes",
          request: "h-2",
        });

        yield* asking("words");
        const free = yield* answers("words", "Ship it tonight", "m-9");
        expect(free?.state).toBe("skipped");
        expect(free?.note).toContain("the human's say");
        yield* human.answer({
          runId: run,
          decision: "words",
          value: "Tomorrow",
          request: "h-3",
        });

        yield* until(
          () => client.run({ runId: run }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );
        const offered = yield* actAs(manager, { kind: "take_offer", run, offer: "ship-it" }, "m-7");
        expect(offered?.state).toBe("skipped");
        expect(offered?.note).toContain("ship with no further Go");
        const started = yield* actAs(
          manager,
          { kind: "start", workflow: "ships-on-start", inputs: {}, task },
          "m-8",
        );
        expect(started?.state).toBe("skipped");
        expect(started?.note).toContain("ship with no further Go");
        const cli = yield* manager
          .start({
            project: world.project,
            id: "ships-on-start",
            request: "m-10",
            input: {},
            text: { note: "now" },
            task,
          })
          .pipe(
            Effect.match({
              onFailure: (cause) =>
                Predicate.hasProperty(cause, "reason") && Predicate.isString(cause.reason)
                  ? cause.reason
                  : "refused without a reason",
              onSuccess: () => null,
            }),
          );
        expect(cli).toContain("ship with no further Go");

        const elsewhere = `${world.home}/elsewhere`;
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${elsewhere}/.collie/workflows`, {
          recursive: true,
        });
        yield* fs.writeFileString(
          `${elsewhere}/.collie/workflows/ships-here.workflow.ts`,
          SHIPS_HERE,
        );
        const there = yield* actAs(
          manager,
          {
            kind: "start",
            workflow: "ships-here",
            inputs: {},
            task,
            workspace: elsewhere,
          },
          "m-11",
        );
        expect(there?.state).toBe("skipped");
        expect(there?.note).toContain("ship with no further Go");
      }),
    ["locked-asks.workflow.ts", "ships-on-start.workflow.ts"],
  ));

test("a Manager's implicit follow-up into a Workflow that ships on start is refused at the act and the door, as its explicit offer is", () =>
  proves(
    "collie-manager-follow-ships-",
    (world) =>
      Effect.gen(function* () {
        const client = yield* connect(world.state);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Ship refunds", project },
            "t-1",
          ))?.task ?? "";
        const run = (yield* human.start({
          project: world.project,
          id: "ship-follow",
          request: "start-1",
          input: { work: "refunds" },
          task,
        })).runId;
        yield* until(
          () => client.run({ runId: run }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );
        const manager = yield* doorAs(world, {
          frontDoor: "agent",
          project: { installation, id: project },
        });
        const followed = yield* actAs(manager, { kind: "followup", run, text: "again" }, "m-1");
        expect({ state: followed?.state, note: followed?.note }).toMatchObject({
          state: "skipped",
          note: expect.stringContaining("ship with no further Go"),
        });
        const door = yield* manager.followUp({ runId: run, text: "again", request: "m-2" }).pipe(
          Effect.match({
            onFailure: (cause) =>
              Predicate.hasProperty(cause, "reason") && Predicate.isString(cause.reason)
                ? cause.reason
                : "refused without a reason",
            onSuccess: () => null,
          }),
        );
        expect(door).toContain("ship with no further Go");
      }),
    ["ship-follow.workflow.ts"],
  ));
