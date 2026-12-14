import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { Action } from "../src/actions";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { until } from "./support/host";
import { proves } from "./support/world";
import type { World } from "./support/world";
import { hostEnvOf, projectsDrawn, sendsTo } from "./manager.test-utils";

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

const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.match({
      onFailure: (cause) =>
        Predicate.hasProperty(cause, "reason") && Predicate.isString(cause.reason)
          ? cause.reason
          : "refused without a reason",
      onSuccess: () => null,
    }),
  );

const managerVoice = (installation: string, project: string) =>
  ({ frontDoor: "agent", project: { installation, id: project } }) satisfies Voice;

test("an agent narrows a Manager's grant but cannot widen it, the next act sees it, and the human's widening reaches the Manager", () =>
  proves(
    "collie-grants-set-",
    (world, core) =>
      Effect.gen(function* () {
        yield* connect(world.state, { hostEnv: hostEnvOf(world, core) });
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const kept = yield* actAs(
          human,
          {
            kind: "manager_set",
            project,
            effort: "low",
            wake: { routine: "next" },
            grants: { merge_shared: "ask" },
          },
          "h-1",
        );
        expect(kept?.state).toBe("applied");
        const terminal = `collie-manager-${project}`;
        core.reportedOnly([terminal]);
        yield* actAs(human, { kind: "manager_open", project }, "open-1");
        yield* core.report(terminal, "idle");
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Handle duplicate refunds", project },
            "t-1",
          ))?.task ?? "";
        const run = (yield* human.start({
          project: world.project,
          id: "attended",
          request: "start-1",
          input: { work: "refunds" },
          task,
        })).runId;
        const manager = yield* doorAs(world, managerVoice(installation, project));

        expect((yield* actAs(manager, { kind: "hold", run }, "m-1"))?.state).toBe("applied");
        const narrowed = yield* actAs(
          manager,
          { kind: "manager_set", project, grants: { heal: "ask" } },
          "m-2",
        );
        expect(narrowed?.state).toBe("applied");
        expect(narrowed?.grants).toMatchObject({ heal: "ask", start: "own", merge_shared: "ask" });
        const lift = yield* actAs(manager, { kind: "release", run }, "m-3");
        expect(lift?.state).toBe("skipped");
        expect(lift?.note).toContain("heal");
        expect(lift?.note).toContain("Escalation");

        const widened = yield* actAs(
          manager,
          { kind: "manager_set", project, grants: { heal: "own" } },
          "m-4",
        );
        expect(widened?.state).toBe("failed");
        expect(widened?.note).toContain("human");
        for (const [index, locked] of ["merge_default", "release", "stage"].entries()) {
          const opened = yield* actAs(
            human,
            { kind: "manager_set", project, grants: { [locked]: "own" } },
            `h-locked-${index}`,
          );
          expect(opened?.state).toBe("failed");
          expect(opened?.note).toContain(locked);
        }

        const restored = yield* actAs(
          human,
          { kind: "manager_set", project, grants: { heal: "own" } },
          "h-2",
        );
        expect(restored?.state).toBe("applied");
        expect(restored?.grants).toMatchObject({ heal: "own", merge_shared: "ask" });
        const told = yield* until(
          () => sendsTo(core, terminal),
          (sent) => Arr.some(sent, Str.includes("heal: own")),
        );
        expect(Arr.some(told, Str.includes("heal: ask"))).toBe(true);
        expect((yield* actAs(manager, { kind: "release", run }, "m-5"))?.state).toBe("applied");

        const policy = (yield* human.manager({ project })).policy;
        expect(policy.routine).toBe("next");
        const projectWhen = yield* projectsDrawn(world);
        const drawn = yield* projectWhen((one) => one?.manager?.grants?.heal === "own", project);
        expect(drawn?.manager?.effort).toBe("low");
        expect(drawn?.manager?.grants).toEqual({
          start: "own",
          follow_up: "own",
          heal: "own",
          answer: "own",
          past_usage: "own",
          locked: ["merge_default", "release", "stage"],
        });
      }),
    ["attended.workflow.ts"],
  ));

test("with heal at ask, one Project's Manager is refused a resume at every door, while the other Project's Manager, the human and chat carrying the human's words go on", () =>
  proves(
    "collie-grants-doors-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const make = (name: string, request: string) =>
          Effect.gen(function* () {
            const project =
              (yield* actAs(human, { kind: "project_create", name }, `${request}-p`))?.project ??
              "";
            const task =
              (yield* actAs(
                human,
                { kind: "create_task", instruction: `Work on ${name}`, project },
                `${request}-t`,
              ))?.task ?? "";
            const run = (yield* human.start({
              project: world.project,
              id: "attended",
              request: `${request}-s`,
              input: { work: name },
              task,
            })).runId;
            return { project, task, run };
          });
        const payments = yield* make("Payments", "pay");
        const ledger = yield* make("Ledger", "led");
        const payer = yield* doorAs(world, managerVoice(installation, payments.project));
        const keeper = yield* doorAs(world, managerVoice(installation, ledger.project));

        expect((yield* actAs(payer, { kind: "hold", run: payments.run }, "u-1"))?.state).toBe(
          "applied",
        );
        expect((yield* actAs(payer, { kind: "release", run: payments.run }, "u-2"))?.state).toBe(
          "applied",
        );

        yield* actAs(
          human,
          { kind: "manager_set", project: payments.project, grants: { heal: "ask" } },
          "h-1",
        );
        const acted = yield* actAs(payer, { kind: "resume", run: payments.run }, "a-1");
        expect(acted?.state).toBe("skipped");
        expect(acted?.note).toContain("heal");
        const controlled = yield* refusal(payer.resume({ runId: payments.run, request: "a-2" }));
        expect(controlled).toContain("heal");
        const held = yield* refusal(
          payer.control({ runId: payments.run, control: "hold", set: true, request: "a-3" }),
        );
        expect(held).toContain("heal");
        const proposed = yield* payer.propose({
          herd: null,
          request: "a-4",
          interpretation: "Resume the payments Run.",
          actions: [{ kind: "resume", run: payments.run }],
        });
        expect(proposed.human).toContain("heal");
        expect(proposed.human).toContain("skipped");

        const other = yield* refusal(
          keeper.control({ runId: ledger.run, control: "hold", set: true, request: "o-1" }),
        );
        expect(other).toBeNull();
        expect((yield* actAs(keeper, { kind: "release", run: ledger.run }, "o-2"))?.state).toBe(
          "applied",
        );
        const theirs = yield* refusal(
          human.control({ runId: payments.run, control: "hold", set: true, request: "h-2" }),
        );
        expect(theirs).toBeNull();
        const words = yield* doorAs(world, {
          frontDoor: "chat",
          conversation: `flock@mk-pc/${installation}:${payments.project}`,
          project: { installation, id: payments.project },
          said: "Lift the hold on the payments Run.",
        });
        expect((yield* actAs(words, { kind: "release", run: payments.run }, "w-1"))?.state).toBe(
          "applied",
        );
      }),
    ["attended.workflow.ts"],
  ));
