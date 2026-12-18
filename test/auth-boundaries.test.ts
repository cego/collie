import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import type { Action } from "../src/actions";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { until } from "./support/host";
import { registeredAt } from "./support/records";
import { proves } from "./support/world";
import type { World } from "./support/world";

type Voice = Parameters<Effect.Success<ReturnType<typeof frontDoor>>["declare"]>[0];

const doorAs = (world: World, voice: Voice) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    yield* door.declare(voice);
    return door;
  });

const hostAs = (world: World, voice: Voice) =>
  Effect.gen(function* () {
    const client = yield* connect(world.state);
    yield* client.declare(voice);
    return client;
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

const registerRunAgent = (world: World, door: Door, task: string, request: string) =>
  Effect.gen(function* () {
    const started = yield* door.start({
      project: world.project,
      id: "attended",
      request,
      input: { work: request },
      task,
    });
    const entry = yield* until(
      () =>
        registeredAt(world.state).pipe(
          Effect.map((entries) =>
            Option.getOrUndefined(Arr.findFirst(entries, (one) => one.runId === started.runId)),
          ),
        ),
      (found) => found !== undefined,
    );
    return { runId: started.runId, agent: entry!.agent };
  });

const refusedThroughActOrPropose = (door: Door, action: Action, request: string) =>
  Effect.gen(function* () {
    const viaAct = yield* actAs(door, action, request).pipe(
      Effect.match({
        onFailure: (cause) => ({
          refused: true,
          proposeOnly:
            Predicate.hasProperty(cause, "reason") &&
            Predicate.isString(cause.reason) &&
            Str.includes("carried out through propose")(cause.reason),
          state: "failed",
        }),
        onSuccess: (outcome) => ({
          refused: outcome?.state === "skipped",
          proposeOnly: false,
          state: outcome?.state ?? "missing",
        }),
      }),
    );
    if (!viaAct.proposeOnly) {
      return viaAct.refused;
    }
    const proposed = yield* door
      .propose({
        herd: null,
        interpretation: `Attempt ${action.kind}`,
        actions: [action],
        request: `${request}-prop`,
      })
      .pipe(
        Effect.match({
          onFailure: () => null,
          onSuccess: (made) => made,
        }),
      );
    if (proposed === null || !proposed.ok) {
      return true;
    }
    if (Str.includes("skipped")(proposed.human) || Str.includes("cannot")(proposed.human)) {
      return true;
    }
    const data = proposed.data;
    if (
      !Predicate.isObject(data) ||
      !Predicate.hasProperty(data, "proposal") ||
      !Predicate.isString(data.proposal) ||
      !Predicate.hasProperty(data, "hash") ||
      !Predicate.isString(data.hash)
    ) {
      return false;
    }
    const confirmed = yield* door
      .confirm({
        proposal: data.proposal,
        hash: data.hash,
        request: `${request}-conf`,
      })
      .pipe(
        Effect.match({
          onFailure: () => true,
          onSuccess: (done) => done.results[0]?.state === "skipped",
        }),
      );
    return confirmed;
  });

test("universal shipLock refuses a non-Manager Run agent on shipping answers, shipping offers, and shipsOnStart starts while humans succeed", () =>
  proves(
    "collie-auth-shiplock-",
    (world) =>
      Effect.gen(function* () {
        const client = yield* connect(world.state);
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${world.home}/outputs.json`, '[{"verdict":"done"}]');
        yield* fs.makeDirectory(`${world.project}/.collie/workflows`, { recursive: true });
        yield* fs.writeFileString(
          `${world.project}/.collie/workflows/locked-asks-agent.workflow.ts`,
          `import { agentWork, ask, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";
const Built = Schema.Struct({ verdict: Schema.String });
export default defineWorkflow({
  id: "locked-asks-agent",
  title: "Agent then shipping asks",
  input: Schema.Struct({ work: Schema.String }),
  hints: { work: "goal" },
  output: Schema.String,
  followUps: [{ id: "ship-it", title: "Ship it", workflow: "ships-on-start", when: "always" }],
  run: ({ input }) =>
    Effect.gen(function* () {
      yield* agentWork({
        operation: "build",
        role: "implementer",
        instructions: "Build {{work}}.",
        input: { work: input.work },
        output: Built,
      });
      const marked = yield* ask({
        name: "marked",
        prompt: "Which way?",
        options: [
          { id: "Release", shipping: "merge", recommended: true },
          { id: "Shared", humansSay: "release" },
          "Plain",
        ],
      });
      const go = yield* ask({
        name: "go",
        prompt: "Merge it?",
        shipping: { action: "merge", head: "abc123" },
        options: [{ id: "Merge", recommended: true }, "Wait"],
      });
      const say = yield* ask({
        name: "say",
        prompt: "Yours to say?",
        humansSay: "stage",
        options: [{ id: "Yes", recommended: true }, "No"],
      });
      const words = yield* ask({ name: "words", prompt: "In your words?", humansSay: "release" });
      return [marked, go, say, words].join(",");
    }),
});
`,
        );
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Ship payments fix", project },
            "t-1",
          ))?.task ?? "";
        const run = (yield* human.start({
          project: world.project,
          id: "locked-asks-agent",
          request: "start-1",
          input: { work: "refunds" },
          task,
        })).runId;

        const entry = yield* until(
          () =>
            registeredAt(world.state).pipe(
              Effect.map((entries) =>
                Option.getOrUndefined(Arr.findFirst(entries, (one) => one.runId === run)),
              ),
            ),
          (found) => found !== undefined,
        );

        const runAgent = yield* doorAs(world, {
          frontDoor: "agent",
          from: { run, agent: entry!.agent },
        });

        const asking = (name: string) =>
          until(
            () => client.run({ runId: run }).pipe(Effect.orDie),
            (view) =>
              Arr.some(view?.waiting ?? [], (one) => one.name === name && one.answer === null),
          );

        yield* asking("marked");
        const markedAct = yield* actAs(
          runAgent,
          { kind: "answer", run, choiceId: "marked", answer: "Release" },
          "ra-1",
        );
        expect(markedAct?.state).toBe("skipped");
        expect(markedAct?.note).toContain("ships (merge)");

        const markedSay = yield* actAs(
          runAgent,
          { kind: "answer", run, choiceId: "marked", answer: "Shared" },
          "ra-2",
        );
        expect(markedSay?.state).toBe("skipped");
        expect(markedSay?.note).toContain("the human's say");

        expect(
          (yield* actAs(
            runAgent,
            { kind: "answer", run, choiceId: "marked", answer: "Plain" },
            "ra-3",
          ))?.state,
        ).toBe("applied");

        yield* asking("go");
        const goAct = yield* actAs(
          runAgent,
          { kind: "answer", run, choiceId: "go", answer: "Merge" },
          "ra-4",
        );
        expect(goAct?.state).toBe("skipped");
        expect(goAct?.note).toContain("Go to merge");

        const goDoor = yield* refusal(
          runAgent.answer({ runId: run, decision: "go", value: "Merge", request: "ra-5" }),
        );
        expect(goDoor).toContain("Go to merge");

        yield* human.answer({ runId: run, decision: "go", value: "Merge", request: "h-go" });

        yield* asking("say");
        const sayAct = yield* actAs(
          runAgent,
          { kind: "answer", run, choiceId: "say", answer: "Yes" },
          "ra-6",
        );
        expect(sayAct?.state).toBe("skipped");
        yield* human.answer({ runId: run, decision: "say", value: "Yes", request: "h-say" });

        yield* asking("words");
        const wordsAct = yield* actAs(
          runAgent,
          { kind: "answer", run, choiceId: "words", answer: "Ship now" },
          "ra-7",
        );
        expect(wordsAct?.state).toBe("skipped");
        yield* human.answer({ runId: run, decision: "words", value: "Tomorrow", request: "h-w" });

        yield* until(
          () => client.run({ runId: run }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
        );

        const offerAct = yield* actAs(
          runAgent,
          { kind: "take_offer", run, offer: "ship-it" },
          "ra-8",
        );
        expect(offerAct?.state).toBe("skipped");
        expect(offerAct?.note).toContain("ship with no further Go");

        const offerDoor = yield* refusal(
          runAgent.invoke({ runId: run, offer: "ship-it", input: {}, request: "ra-9" }),
        );
        expect(offerDoor).toContain("ship with no further Go");

        const startAct = yield* actAs(
          runAgent,
          { kind: "start", workflow: "ships-on-start", inputs: {}, task },
          "ra-10",
        );
        expect(startAct?.state).toBe("skipped");
        expect(startAct?.note).toContain("ship with no further Go");

        const startDoor = yield* refusal(
          runAgent.start({
            project: world.project,
            id: "ships-on-start",
            request: "ra-11",
            input: {},
            task,
          }),
        );
        expect(startDoor).toContain("ship with no further Go");

        const humanStart = yield* human.start({
          project: world.project,
          id: "ships-on-start",
          request: "h-start",
          input: {},
          task,
        });
        expect(humanStart.runId).toMatch(/^run-/);
      }),
    ["attended.workflow.ts", "locked-asks.workflow.ts", "ships-on-start.workflow.ts"],
  ));

test("default-deny managerAdmission refuses unallowlisted actions and linear_move_back while allowing humans and Project-scoped Manager acts", () =>
  proves(
    "collie-auth-manager-admission-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const task =
          (yield* actAs(human, { kind: "create_task", instruction: "Audit auth", project }, "t-1"))
            ?.task ?? "";
        const run = (yield* human.start({
          project: world.project,
          id: "attended",
          request: "s-1",
          input: { work: "audit" },
          task,
        })).runId;

        const manager = yield* doorAs(world, {
          frontDoor: "agent",
          project: { installation, id: project },
        });

        const denied: ReadonlyArray<Action> = [
          {
            kind: "schedule_add",
            name: "nightly",
            cron: "0 2 * * *",
            start: { workflow: "attended", inputs: { work: "nightly" }, workspace: world.project },
          },
          { kind: "schedule_pause", name: "nightly" },
          { kind: "schedule_resume", name: "nightly" },
          { kind: "schedule_remove", name: "nightly" },
          {
            kind: "set_verification",
            run,
            name: "evil",
            command: { executable: "echo", argv: ["hi"], cwd: world.project },
          },
          {
            kind: "update_defaults",
            change: "add-constraint",
            workspace: world.project,
            text: "none",
          },
          { kind: "fork_definition", what: "workflow", name: "attended", as: "evil" },
          { kind: "upgrade" },
          { kind: "onboard" },
          { kind: "cleanup" },
          { kind: "home_cleanup" },
          { kind: "project_create", name: "Rogue" },
          { kind: "project_suggestion_dismiss", key: "repo:acme/rogue" },
          { kind: "linear_move_back", issue: "PAY-1" },
        ];

        for (const [index, action] of denied.entries()) {
          expect(yield* refusedThroughActOrPropose(manager, action, `deny-${index}`)).toBe(true);
        }

        const allowed = yield* actAs(
          manager,
          { kind: "task_post", task, text: "Manager coordination note" },
          "allow-1",
        );
        expect(allowed?.state).toBe("applied");

        const humanCreate = yield* actAs(
          human,
          { kind: "project_create", name: "AllowedByHuman" },
          "h-create",
        );
        expect(humanCreate?.state).toBe("applied");
      }),
    ["attended.workflow.ts"],
  ));

test("default-deny managerBound refuses direct mutating Host RPCs for Project Managers while read RPCs and DOOR_ACTS still work", () =>
  proves(
    "collie-auth-manager-bound-",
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
            { kind: "create_task", instruction: "Guard RPC door", project },
            "t-1",
          ))?.task ?? "";
        const run = (yield* human.start({
          project: world.project,
          id: "attended",
          request: "s-1",
          input: { work: "door" },
          task,
        })).runId;

        const managerHost = yield* hostAs(world, {
          frontDoor: "agent",
          project: { installation, id: project },
        });

        expect(
          yield* refusal(
            managerHost.grant({
              runId: run,
              name: "evil",
              command: { executable: "echo", argv: ["hi"], cwd: world.project },
              request: "rpc-grant",
            }),
          ),
        ).not.toBeNull();
        expect(
          yield* refusal(
            managerHost.publish({
              runId: run,
              title: "t",
              file: "f",
              pushOnly: true,
              skipCi: true,
              request: "rpc-pub",
            }),
          ),
        ).not.toBeNull();
        expect(
          yield* refusal(
            managerHost.changeIntent({
              runId: run,
              change: { kind: "set-goal", goal: "hijacked" },
              propagate: false,
              request: "rpc-intent",
            }),
          ),
        ).not.toBeNull();
        expect(
          yield* refusal(
            managerHost.endAgent({ runId: run, agent: "builder-1", request: "rpc-end" }),
          ),
        ).not.toBeNull();
        expect(
          yield* refusal(
            managerHost.dispose({
              runId: run,
              kind: "abandoned",
              ref: "x",
              note: null,
              request: "rpc-dispose",
            }),
          ),
        ).not.toBeNull();
        expect(
          yield* refusal(
            managerHost.withdrawNote({ runId: run, note: "n-1", request: "rpc-note" }),
          ),
        ).not.toBeNull();
        expect(
          yield* refusal(
            managerHost.setFinding({
              runId: run,
              id: "f-1",
              status: "dismissed",
              reason: null,
              request: "rpc-finding",
            }),
          ),
        ).not.toBeNull();
        expect(
          yield* refusal(
            managerHost.changeThreadWrite({
              runId: run,
              mr: "mr-1",
              write: { _tag: "ResolveThread", thread: "t-1", resolved: true },
            }),
          ),
        ).not.toBeNull();
        expect(
          yield* refusal(
            managerHost.setSettings({
              settings: [],
              request: "rpc-settings",
            }),
          ),
        ).not.toBeNull();
        expect(
          yield* refusal(
            managerHost.setSharedDefinitions({
              definitions: [],
              request: "rpc-defs",
            }),
          ),
        ).not.toBeNull();
        expect(
          yield* refusal(
            managerHost.changeSchedule({
              change: { change: "remove", name: "nightly" },
              request: "rpc-sched",
            }),
          ),
        ).not.toBeNull();
        expect(yield* refusal(managerHost.sweep({ request: "rpc-sweep" }))).not.toBeNull();
        const briefPath = `${world.project}/brief.md`;
        yield* (yield* FileSystem.FileSystem).writeFileString(briefPath, "Brief.");
        expect(
          yield* refusal(
            managerHost.artefactRegister({
              project,
              path: briefPath,
              request: "rpc-artefact",
            }),
          ),
        ).toContain("Host RPC door");

        const view = yield* managerHost.run({ runId: run });
        expect(view?.runId).toBe(run);

        const held = yield* managerHost.control({
          runId: run,
          control: "hold",
          set: true,
          request: "rpc-hold",
        });
        expect(held.applied).toBe(true);
      }),
    ["attended.workflow.ts"],
  ));

test("non-Manager Run agents are refused admin/manager/project/schedule/verification actions and cross-Run grant, while own-Run grant succeeds", () =>
  proves(
    "collie-auth-run-agent-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Run agent bounds", project },
            "t-1",
          ))?.task ?? "";
        const own = yield* registerRunAgent(world, human, task, "s-own");
        const otherTask =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Other task", project },
            "t-other",
          ))?.task ?? "";
        const otherRun = (yield* human.start({
          project: world.project,
          id: "attended",
          request: "s-other",
          input: { work: "other" },
          task: otherTask,
        })).runId;

        const runAgent = yield* hostAs(world, {
          frontDoor: "agent",
          from: { run: own.runId, agent: own.agent },
        });

        const denied: ReadonlyArray<Action> = [
          { kind: "manager_set", project, grants: { heal: "ask" } },
          { kind: "manager_open", project },
          { kind: "project_create", name: "Rogue" },
          { kind: "project_star", project },
          {
            kind: "schedule_add",
            name: "nightly",
            cron: "0 2 * * *",
            start: { workflow: "attended", inputs: { work: "nightly" }, workspace: world.project },
          },
          {
            kind: "set_verification",
            run: own.runId,
            name: "check",
            command: { executable: "echo", argv: ["hi"], cwd: world.project },
          },
          { kind: "upgrade" },
          { kind: "cleanup" },
          { kind: "home_cleanup" },
          { kind: "onboard" },
          {
            kind: "update_defaults",
            change: "add-constraint",
            workspace: world.project,
            text: "none",
          },
          { kind: "fork_definition", what: "workflow", name: "attended", as: "evil" },
        ];

        for (const [index, action] of denied.entries()) {
          expect(yield* refusedThroughActOrPropose(runAgent, action, `ra-deny-${index}`)).toBe(
            true,
          );
        }

        const crossGrant = yield* refusal(
          runAgent.grant({
            runId: otherRun,
            name: "cross-check",
            command: { executable: "echo", argv: ["cross"], cwd: world.project },
            request: "ra-grant-cross",
          }),
        );
        expect(crossGrant).not.toBeNull();

        const ownGrant = yield* runAgent.grant({
          runId: own.runId,
          name: "own-check",
          command: { executable: "echo", argv: ["own"], cwd: world.project },
          request: "ra-grant-own",
        });
        expect(Arr.some(ownGrant, (spec) => spec.name === "own-check")).toBe(true);

        const crossScopeDenied: ReadonlyArray<Action> = [
          { kind: "hold", run: otherRun },
          { kind: "stop", run: otherRun },
          { kind: "answer", run: otherRun, choiceId: "go", answer: "yes" },
          {
            kind: "update_intent",
            run: otherRun,
            change: "set-goal",
            patch: "hijacked",
            base_version: 0,
          },
          { kind: "set_finding", run: otherRun, id: "f-1", status: "dismissed" },
          { kind: "task_post", task: otherTask, text: "spoofed post" },
          { kind: "task_edit_spec", task: otherTask, text: "hijacked spec", base_revision: 0 },
          { kind: "task_adopt_plan", task: otherTask, run: otherRun },
          { kind: "task_start", task: otherTask, revision: 1, workspace: world.project },
          { kind: "create_task", instruction: "Rogue project task", project },
          { kind: "create_task", instruction: "Rogue unfiled task" },
        ];
        for (const [index, action] of crossScopeDenied.entries()) {
          expect(yield* refusedThroughActOrPropose(runAgent, action, `ra-cross-${index}`)).toBe(
            true,
          );
        }
        expect(
          yield* refusal(
            runAgent.control({
              runId: otherRun,
              control: "hold",
              set: true,
              request: "ra-door-hold-cross",
            }),
          ),
        ).not.toBeNull();

        const ownPost = yield* actAs(
          runAgent,
          { kind: "task_post", task, text: "own task update" },
          "ra-own-post",
        );
        expect(ownPost?.state).toBe("applied");

        const ownHold = yield* actAs(runAgent, { kind: "hold", run: own.runId }, "ra-own-hold");
        expect(ownHold?.state).toBe("applied");
      }),
    ["attended.workflow.ts"],
  ));

test("outsideAuthority fails closed on nonexistent or foreign Runs, mismatched installations, missing task on start, and missing project on intake/create_task", () =>
  proves(
    "collie-auth-outside-authority-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const installation = (yield* hostInstallation(world.state)) ?? "";
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const payments =
          (yield* actAs(human, { kind: "project_create", name: "Payments" }, "p-1"))?.project ?? "";
        const ledger =
          (yield* actAs(human, { kind: "project_create", name: "Ledger" }, "p-2"))?.project ?? "";
        const ledgerTask =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Ledger work", project: ledger },
            "t-ledger",
          ))?.task ?? "";
        const ledgerRun = (yield* human.start({
          project: world.project,
          id: "attended",
          request: "s-ledger",
          input: { work: "ledger" },
          task: ledgerTask,
        })).runId;

        const manager = yield* doorAs(world, {
          frontDoor: "agent",
          project: { installation, id: payments },
        });

        const missingRun = yield* actAs(
          manager,
          { kind: "hold", run: "run-does-not-exist" },
          "oa-missing-run",
        );
        expect(missingRun?.state).toBe("skipped");

        const foreignRun = yield* actAs(manager, { kind: "hold", run: ledgerRun }, "oa-foreign");
        expect(foreignRun?.state).toBe("skipped");

        const startNoTask = yield* actAs(
          manager,
          {
            kind: "start",
            workflow: "attended",
            inputs: { work: "orphan" },
            workspace: world.project,
          },
          "oa-start-no-task",
        );
        expect(startNoTask?.state).toBe("skipped");

        const createNoProject = yield* actAs(
          manager,
          { kind: "create_task", instruction: "Unassigned task" },
          "oa-create-no-project",
        );
        expect(createNoProject?.state).toBe("skipped");

        const linearNoProject = yield* actAs(
          manager,
          { kind: "linear_intake", issue: "PAY-99" },
          "oa-linear-no-project",
        );
        expect(linearNoProject?.state).toBe("skipped");

        const issueNoProject = yield* actAs(
          manager,
          { kind: "issue_intake", issue: "#99" },
          "oa-issue-no-project",
        );
        expect(issueNoProject?.state).toBe("skipped");

        const spoofedManager = yield* doorAs(world, {
          frontDoor: "agent",
          project: { installation: "other-installation", id: payments },
        });
        const wrongInst = yield* actAs(
          spoofedManager,
          { kind: "manager_set", project: payments, grants: { heal: "ask" } },
          "oa-wrong-inst",
        );
        expect(wrongInst?.state).toBe("skipped");

        const wrongInstReply = yield* actAs(
          spoofedManager,
          { kind: "manager_reply", to: "operator", words: "spoofed news" },
          "oa-wrong-inst-reply",
        );
        expect(wrongInstReply?.state).toBe("skipped");
      }),
    ["attended.workflow.ts"],
  ));

test("task_adopt_plan rejects path traversal in action.run and rejects an existing Run belonging to a different Task", () =>
  proves(
    "collie-auth-adopt-plan-",
    (world) =>
      Effect.gen(function* () {
        yield* connect(world.state);
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const taskA =
          (yield* actAs(human, { kind: "create_task", instruction: "Task A" }, "t-a"))?.task ?? "";
        const taskB =
          (yield* actAs(human, { kind: "create_task", instruction: "Task B" }, "t-b"))?.task ?? "";
        const runB = (yield* human.start({
          project: world.project,
          id: "attended",
          request: "s-b",
          input: { work: "b" },
          task: taskB,
        })).runId;

        const fs = yield* FileSystem.FileSystem;
        const escapedPlan = `${world.state}/escaped/plan`;
        yield* fs.makeDirectory(escapedPlan, { recursive: true });
        yield* fs.writeFileString(`${escapedPlan}/SPEC.md`, "# Escaped secret spec\n");

        const foreignPlan = `${world.state}/runs/${runB}/plan`;
        yield* fs.makeDirectory(foreignPlan, { recursive: true });
        yield* fs.writeFileString(`${foreignPlan}/SPEC.md`, "# Task B private spec\n");

        const traversal = yield* actAs(
          human,
          { kind: "task_adopt_plan", task: taskA, run: "../escaped" },
          "adopt-traversal",
        );
        expect(traversal?.state).toBe("failed");

        const crossTask = yield* actAs(
          human,
          { kind: "task_adopt_plan", task: taskA, run: runB },
          "adopt-cross",
        );
        expect(crossTask?.state).toBe("failed");

        const contextA = yield* human.taskContext({ task: taskA });
        expect(contextA?.current).toBeNull();
      }),
    ["attended.workflow.ts"],
  ));
