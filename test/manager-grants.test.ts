import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import { VOICE_HEADER, voiceHeader } from "../src/board-model";
import type { Action } from "../src/actions";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { until } from "./support/host";
import { proves } from "./support/world";
import type { World } from "./support/world";
import { FIRST_SPEC } from "./task-context.fixture";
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
  ({
    frontDoor: "agent",
    project: { installation, id: project },
  }) satisfies Voice;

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
            grants: { future_grant: "ask" },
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
            {
              kind: "create_task",
              instruction: "Handle duplicate refunds",
              project,
            },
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
        expect(narrowed?.grants).toMatchObject({
          heal: "ask",
          start: "own",
          merge_shared: "own",
          future_grant: "ask",
        });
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
        expect(restored?.grants).toMatchObject({
          heal: "own",
          merge_shared: "own",
          future_grant: "ask",
        });
        const told = yield* until(
          () => sendsTo(core, terminal),
          (sent) => Arr.some(sent, Str.includes("heal: own")),
        );
        expect(Arr.some(told, Str.includes("heal: ask"))).toBe(true);
        expect((yield* actAs(manager, { kind: "release", run }, "m-5"))?.state).toBe("applied");
        const batch = yield* manager.act({
          actions: [
            { kind: "hold", run },
            { kind: "manager_set", project, grants: { heal: "ask" } },
            { kind: "release", run },
          ],
          request: "m-6",
        });
        expect(Arr.map(batch, (one) => one.state)).toEqual(["applied", "applied", "skipped"]);
        yield* actAs(human, { kind: "manager_set", project, grants: { heal: "own" } }, "h-3");

        const handover = yield* human.read({
          tool: "collie_handover",
          input: { project },
        });
        expect(handover).toContain("heal: own");
        expect(handover).toContain("merge_default, release, stage stay the human's");

        const policy = (yield* human.manager({ project })).policy;
        expect(policy.routine).toBe("next");
        const projectWhen = yield* projectsDrawn(world);
        const drawn = yield* projectWhen((one) => one?.grants?.heal === "own", project);
        expect(drawn?.manager?.effort).toBe("low");
        expect(drawn?.manager?.grants).toEqual(drawn?.grants);
        expect(drawn?.grants).toEqual({
          start: "own",
          follow_up: "own",
          heal: "own",
          answer: "own",
          past_usage: "own",
          merge_shared: "own",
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
                {
                  kind: "create_task",
                  instruction: `Work on ${name}`,
                  project,
                },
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
          {
            kind: "manager_set",
            project: payments.project,
            grants: { heal: "ask" },
          },
          "h-1",
        );
        const acted = yield* actAs(payer, { kind: "resume", run: payments.run }, "a-1");
        expect(acted?.state).toBe("skipped");
        expect(acted?.note).toContain("heal");
        const controlled = yield* refusal(payer.resume({ runId: payments.run, request: "a-2" }));
        expect(controlled).toContain("heal");
        const held = yield* refusal(
          payer.control({
            runId: payments.run,
            control: "hold",
            set: true,
            request: "a-3",
          }),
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
          keeper.control({
            runId: ledger.run,
            control: "hold",
            set: true,
            request: "o-1",
          }),
        );
        expect(other).toBeNull();
        expect((yield* actAs(keeper, { kind: "release", run: ledger.run }, "o-2"))?.state).toBe(
          "applied",
        );
        const theirs = yield* refusal(
          human.control({
            runId: payments.run,
            control: "hold",
            set: true,
            request: "h-2",
          }),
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

test("with no grant set a Manager starts a Run and follows one up on its own", () =>
  proves(
    "collie-grants-default-",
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
            { kind: "create_task", instruction: "Handle refunds", project },
            "t-1",
          ))?.task ?? "";
        const manager = yield* doorAs(world, managerVoice(installation, project));
        const started = yield* actAs(
          manager,
          {
            kind: "start",
            workflow: "plain-follow",
            inputs: { work: "refunds" },
            task,
            workspace: world.project,
          },
          "m-1",
        );
        expect({ state: started?.state, note: started?.note }).toMatchObject({
          state: "applied",
        });
        const run = started?.run ?? "";
        yield* until(
          () => client.run({ runId: run }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );
        const followed = yield* actAs(
          manager,
          { kind: "followup", run, text: "Now the chargebacks." },
          "m-2",
        );
        expect({ state: followed?.state, note: followed?.note }).toMatchObject({
          state: "applied",
        });
        const next = Arr.findFirst(
          Str.split(followed?.note ?? "", " "),
          (word) => Str.startsWith("run-")(word) && word !== run,
        );
        expect(next._tag).toBe("Some");
        const carried = next._tag === "Some" ? next.value : "";
        expect((yield* client.run({ runId: carried }).pipe(Effect.orDie))?.parent).toBe(run);
      }),
    ["plain-follow.workflow.ts"],
  ));

test("a Manager whose Project is archived or missing is refused, never admitted for want of grants", () =>
  proves(
    "collie-grants-archived-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        expect((yield* actAs(human, { kind: "project_archive", project }, "a-1"))?.state).toBe(
          "applied",
        );
        const start = {
          kind: "start",
          workflow: "plain-follow",
          inputs: { work: "refunds" },
          workspace: world.project,
        } satisfies Action;
        for (const [index, id] of [project, "project-missing"].entries()) {
          const manager = yield* doorAs(world, managerVoice(installation, id));
          const started = yield* actAs(manager, start, `m-${index}`);
          expect({ state: started?.state, note: started?.note }).toMatchObject({
            state: "skipped",
            note: expect.stringContaining("archived or missing"),
          });
        }
      }),
    ["plain-follow.workflow.ts"],
  ));

test("with start at ask a Manager's start through the CLI's own payload is refused, and on a shared chat channel each request is judged by the conversation it names", () =>
  proves(
    "collie-grants-payload-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Handle refunds", project },
            "t-1",
          ))?.task ?? "";
        const run = (yield* human.start({
          project: world.project,
          id: "attended",
          request: "start-1",
          input: { work: "refunds" },
          task,
        })).runId;
        yield* actAs(
          human,
          {
            kind: "manager_set",
            project,
            grants: { start: "ask", heal: "ask" },
          },
          "h-1",
        );
        const manager = yield* doorAs(world, managerVoice(installation, project));
        const cli = yield* refusal(
          manager.start({
            project: world.project,
            id: "plain-follow",
            request: "m-1",
            input: { work: "refunds" },
            text: { work: "refunds" },
            task,
          }),
        );
        expect(cli).toContain("start grant");

        const shared = yield* frontDoor(socketOf(world.state));
        const theirs = {
          conversation: `flock@mk-pc/${installation}:${project}`,
          said: "Hold the refunds Run.",
        };
        const its = {
          conversation: `flock@mk-pc/task:${installation}:${task}`,
        };
        yield* shared.declare({
          frontDoor: "chat",
          ...theirs,
          project: { installation, id: project },
        });
        yield* shared.declare({
          frontDoor: "chat",
          ...its,
          project: { installation, id: project },
        });
        const as = (conversation: string) => ({
          [VOICE_HEADER]: voiceHeader(conversation),
        });
        const humanSaid = yield* refusal(
          shared
            .control({ runId: run, control: "hold", set: true, request: "c-1" })
            .pipe(RpcClient.withHeaders(as(theirs.conversation))),
        );
        expect(humanSaid).toBeNull();
        const chats = yield* refusal(
          shared
            .control({
              runId: run,
              control: "hold",
              set: false,
              request: "c-2",
            })
            .pipe(RpcClient.withHeaders(as(its.conversation))),
        );
        expect(chats).toContain("heal");
      }),
    ["attended.workflow.ts", "plain-follow.workflow.ts"],
  ));

test("a Manager's batch of controls reads its Project's grants once, at the act and at the control door it re-enters", () =>
  proves(
    "collie-grants-batch-",
    (world) =>
      Effect.gen(function* () {
        const spans: Array<string> = [];
        const collector = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              fetch: (request) =>
                request.arrayBuffer().then((body) => {
                  const sent = new TextDecoder().decode(
                    request.headers.get("content-encoding") === "gzip"
                      ? Bun.gunzipSync(body)
                      : body,
                  );
                  for (const [, name] of Str.matchAll(/"name":\s*"(runActions\.[A-Za-z]+)"/g)(
                    sent,
                  )) {
                    spans.push(name ?? "");
                  }
                  return Response.json({});
                }),
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        );
        yield* connect(world.state, {
          hostEnv: {
            OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.port}`,
            OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
            COLLIE_TELEMETRY_INTERVAL_MS: "1000",
            COLLIE_TRACE_MIN_MS: "0",
            COLLIE_TRACE_MAX_PER_SEC: "0",
          },
        });
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Handle refunds", project },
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
        const batch = yield* manager.act({
          actions: [
            { kind: "hold", run },
            { kind: "release", run },
          ],
          request: "m-1",
        });
        expect(Arr.map(batch, (one) => one.state)).toEqual(["applied", "applied"]);
        const admitted = (name: string) => Arr.filter(spans, (one) => one === name).length;
        yield* until(
          () => Effect.succeed(admitted("runActions.grantsFor")),
          (count) => count >= 4,
        );
        expect(admitted("runActions.ownersGrants")).toBe(1);
      }),
    ["attended.workflow.ts"],
  ));

test("with start at ask a Manager is refused task_start and issue_intake, and task_start into a shipsOnStart workflow is locked", () =>
  proves(
    "collie-grants-task-start-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${world.project}/.collie/workflows`, { recursive: true });
        yield* fs.writeFileString(
          `${world.project}/.collie/workflows/ships-from-plan.workflow.ts`,
          `import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "ships-from-plan",
  input: Schema.Struct({ work: Schema.String }),
  hints: { work: "work-source" },
  shipsOnStart: "release",
  output: Schema.String,
  run: ({ input }) => Effect.succeed(input.work),
});
`,
        );
        yield* connect(world.state);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Queued work", project },
            "t-1",
          ))?.task ?? "";
        const edited = yield* actAs(
          human,
          { kind: "task_edit_spec", task, base_revision: 0, text: FIRST_SPEC },
          "t-spec",
        );
        expect(edited?.state).toBe("applied");
        yield* actAs(
          human,
          { kind: "manager_set", project, grants: { start: "ask" } },
          "h-ask",
        );
        const manager = yield* doorAs(world, managerVoice(installation, project));
        const started = yield* actAs(
          manager,
          {
            kind: "task_start",
            task,
            revision: 1,
            workflow: "builds-from-plan",
            workspace: world.project,
            inputs: { gates: world.home },
          },
          "m-task-start",
        );
        expect(started?.state).toBe("skipped");
        expect(started?.note).toContain("start grant");
        const intaked = yield* actAs(
          manager,
          { kind: "issue_intake", project, issue: "42" },
          "m-issue-intake",
        );
        expect(intaked?.state).toBe("skipped");
        expect(intaked?.note).toContain("start grant");

        yield* actAs(
          human,
          { kind: "manager_set", project, grants: { start: "own" } },
          "h-own",
        );
        const shipped = yield* actAs(
          manager,
          {
            kind: "task_start",
            task,
            revision: 1,
            workflow: "ships-from-plan",
            workspace: world.project,
            inputs: {},
          },
          "m-ships-start",
        );
        expect(shipped?.state).toBe("skipped");
        expect(shipped?.note).toContain("ship with no further Go");
      }),
    ["builds-from-plan.workflow.ts"],
  ));
