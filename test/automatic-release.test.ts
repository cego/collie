import { Database } from "bun:sqlite";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Deferred, Effect, Fiber, FileSystem, Layer, Stream, SubscriptionRef } from "effect";
import type { Action } from "../src/actions";
import { agentsLayer } from "../src/agents";
import type { TaskView } from "../src/board-model";
import { writeConfigValue } from "../src/config";
import { Registry, foundationLayer, registryLayer } from "../src/engine";
import type { HostServices } from "../src/engine";
import { Herdr } from "../src/herdr";
import { connect, frontDoor, socketOf } from "../src/host";
import { autoReleaseOver } from "../src/side-jobs";
import { Store } from "../src/store";
import { stopHost, until } from "./support/host";
import { FakeBin } from "./support/bin";
import { runEffect } from "./support/effect";
import { forgeOnPath, serveForges } from "./support/forge";
import type { FakeMr, ForgeModel } from "./support/forge";
import { Rig } from "./support/recorder";
import { proves } from "./support/world";
import type { World } from "./support/world";
import { hostEnvOf } from "./manager.test-utils";
import { commit, git } from "./shared-branches.test-utils";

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

const boardTasks = (world: World) =>
  Effect.gen(function* () {
    const door = yield* frontDoor(socketOf(world.state));
    const drawn = yield* SubscriptionRef.make<ReadonlyArray<TaskView>>([]);
    yield* door.board().pipe(
      Stream.runForEach((message) =>
        message._tag === "Snapshot"
          ? SubscriptionRef.set(drawn, message.tasks)
          : message._tag === "Upsert"
            ? SubscriptionRef.update(drawn, (all) => [
                ...Arr.filter(all, (one) => one.id !== message.task.id),
                message.task,
              ])
            : message._tag === "Remove"
              ? SubscriptionRef.update(drawn, (all) =>
                  Arr.filter(all, (one) => one.id !== message.id),
                )
              : Effect.void,
      ),
      Effect.forkScoped,
    );
    return (wanted: (tasks: ReadonlyArray<TaskView>) => boolean) =>
      until(() => SubscriptionRef.get(drawn), wanted);
  });

const PROJECT_PATH = "gitlab.example.com/mk/app";
const mrUrl = (iid: string) => `https://${PROJECT_PATH}/-/merge_requests/${iid}`;

const setupSharedRepo = Effect.fn("test.setupSharedRepo")(function* (world: World) {
  const fs = yield* FileSystem.FileSystem;
  const root = `${world.home}/work`;
  const origin = `${world.home}/origin.git`;
  const checkout = `${root}/mk/app`;
  const remote = `https://${PROJECT_PATH}.git`;
  yield* writeConfigValue(world.config, "projects.root", root);
  yield* fs.makeDirectory(origin, { recursive: true });
  yield* git(origin, "init", "-q", "--bare", "-b", "main");
  yield* fs.makeDirectory(checkout, { recursive: true });
  yield* git(checkout, "init", "-q", "-b", "main");
  yield* git(checkout, "config", "user.name", "Test");
  yield* git(checkout, "config", "user.email", "test@example.com");
  yield* git(checkout, "remote", "add", "origin", remote);
  yield* git(checkout, "config", `url.${origin}.insteadOf`, remote);
  yield* commit(checkout, "app.txt", "app\n", "Start app");
  yield* git(checkout, "push", "-q", "origin", "main");
});

const readyMr = (
  iid: string,
  opts: {
    readonly head: string;
    readonly sourceBranch: string;
    readonly targetBranch: string;
    readonly state?: FakeMr["state"];
    readonly draft?: boolean;
    readonly autoMerge?: boolean;
    readonly approvers?: ReadonlyArray<string>;
    readonly required?: number;
  },
) =>
  ({
    project: PROJECT_PATH,
    iid,
    state: opts.state ?? "open",
    ...(opts.draft !== undefined && { draft: opts.draft }),
    ...(opts.autoMerge !== undefined && { autoMerge: opts.autoMerge }),
    head: opts.head,
    sourceBranch: opts.sourceBranch,
    targetBranch: opts.targetBranch,
    mergeable: "yes",
    checks: [{ name: "test", state: "passed" }],
    approvers: [...(opts.approvers ?? ["alice"])],
    required: opts.required ?? 1,
  }) satisfies FakeMr;

const withForge = (world: World, core: Parameters<typeof hostEnvOf>[1], model: ForgeModel) =>
  Effect.gen(function* () {
    const bin = yield* FakeBin.make(`${world.home}/bin`);
    const gitlab = yield* forgeOnPath(bin, "gitlab", model);
    const COLLIE_FORGE_API = yield* serveForges(gitlab);
    yield* bin.restore();
    const hostEnv = {
      ...hostEnvOf(world, core),
      PATH: `${bin.dir}:${Bun.env.PATH}`,
      COLLIE_FORGE_API,
      COLLIE_HOST_MERGES_EVERY: "50 millis",
    };
    const client = yield* connect(world.state, { hostEnv });
    return { client, gitlab, hostEnv };
  });

test("automatic Project starts one Release Run for two stacked MRs, merges in stack order, records policy Go, and logs start and Go in manager RPC", () =>
  proves(
    "collie-auto-release-stacked-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, gitlab } = yield* withForge(world, core, {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "mk",
          mrs: [
            readyMr("10", {
              head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              sourceBranch: "feat/base",
              targetBranch: "main",
            }),
            readyMr("11", {
              head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              sourceBranch: "feat/top",
              targetBranch: "feat/base",
            }),
          ],
        });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const waitTasks = yield* boardTasks(world);
        const project =
          (yield* actAs(human, { kind: "project_create", name: "App" }, "p-1"))?.project ?? "";
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Ship stacked", project },
            "t-1",
          ))?.task ?? "";

        const p1 = (yield* human.start({
          project: world.project,
          id: "records-mr",
          request: "prod-1",
          input: { mr: mrUrl("10") },
          task,
        })).runId;
        const p2 = (yield* human.start({
          project: world.project,
          id: "records-mr",
          request: "prod-2",
          input: { mr: mrUrl("11") },
          task,
        })).runId;
        yield* until(
          () => Effect.all([client.run({ runId: p1 }), client.run({ runId: p2 })]),
          ([a, b]) => a?.status.status === "complete" && b?.status.status === "complete",
        );
        yield* waitTasks((all) =>
          Arr.some(
            all,
            (one) =>
              one.id === task &&
              (one.mrs?.length ?? 0) === 2 &&
              Arr.every(one.mrs ?? [], (mr) => mr.state === "open" && mr.head !== null),
          ),
        );
        expect(
          (yield* actAs(human, { kind: "manager_set", project, release: "automatic" }, "p-auto"))
            ?.state,
        ).toBe("applied");

        const allRuns = yield* until(
          () => client.runs({}),
          (all) => Arr.some(all, (one) => one.workflow === "release" && one.parent === null),
        );
        const releaseRuns = Arr.filter(
          allRuns,
          (one) => one.workflow === "release" && one.parent === null,
        );
        expect(releaseRuns.length).toBe(1);
        const releaseRun = releaseRuns[0]!;
        const finished = yield* until(
          () => client.run({ runId: releaseRun.runId }),
          (one) => one?.status.status === "complete" || one?.status.status === "failed",
        );
        expect(finished?.status).toMatchObject({ status: "complete" });
        const merged = yield* gitlab.model();
        expect(Arr.map(merged.merges ?? [], (one) => one.key)).toEqual([
          `${PROJECT_PATH}!10`,
          `${PROJECT_PATH}!11`,
        ]);
        const fs = yield* FileSystem.FileSystem;
        const rootLog = yield* fs.readFileString(`${world.state}/runs/${releaseRun.runId}/log.txt`);
        expect(rootLog).toContain("tagged v1.0.0 once");
        const member1Log = yield* fs.readFileString(
          `${world.state}/runs/${releaseRun.runId}.member-1/log.txt`,
        );
        expect(member1Log).toContain("Release policy");

        const report = yield* human.manager({ project });
        const entries = report.log?.entries ?? [];
        const startEntry = Option.getOrUndefined(
          Arr.findFirst(entries, (one) => one.act?.kind === "release_start"),
        );
        const goEntries = Arr.filter(entries, (one) => one.act?.kind === "release_go");
        const mergeEntries = Arr.filter(entries, (one) => one.act?.kind === "release_merge");
        expect(startEntry).toBeDefined();
        expect(startEntry?.by).toBe("host");
        expect(startEntry?.why).toContain("automatic");
        expect(startEntry?.evidence.length).toBeGreaterThan(0);
        expect(goEntries.length).toBe(2);
        for (const entry of goEntries) {
          expect(entry.by).toBe("host");
          expect(entry.why).toContain("automatic");
          expect(entry.evidence.length).toBeGreaterThan(0);
        }
        expect(mergeEntries.length).toBe(2);
        for (const entry of mergeEntries) {
          expect(entry.by).toBe("host");
          expect(entry.undo).toBeUndefined();
          expect(entry.why).toContain("no undo");
          expect(entry.receipt?.note).toContain("no undo");
        }
      }),
    ["records-mr.workflow.ts", "release.workflow.ts"],
  ));

test("manual Project starts no Release Run for the same finished Task", () =>
  proves(
    "collie-manual-no-release-",
    (world, core) =>
      Effect.gen(function* () {
        const { client } = yield* withForge(world, core, {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "mk",
          mrs: [
            readyMr("20", {
              head: "cccccccccccccccccccccccccccccccccccccccc",
              sourceBranch: "feat/manual",
              targetBranch: "main",
            }),
          ],
        });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "ManualApp" }, "p-1"))?.project ??
          "";
        const task =
          (yield* actAs(human, { kind: "create_task", instruction: "Stay manual", project }, "t-1"))
            ?.task ?? "";
        const prod = (yield* human.start({
          project: world.project,
          id: "records-mr",
          request: "prod-1",
          input: { mr: mrUrl("20") },
          task,
        })).runId;
        yield* until(
          () => client.run({ runId: prod }),
          (one) => one?.status.status === "complete",
        );
        yield* Effect.sleep("250 millis");
        const allRuns = yield* client.runs({});
        expect(Arr.filter(allRuns, (one) => one.workflow === "release")).toEqual([]);
      }),
    ["records-mr.workflow.ts", "release.workflow.ts"],
  ));

test("switching to manual while Release is waiting shows one human Go on TaskView when ready, and stale-target proof produces no merge", () =>
  proves(
    "collie-auto-switch-manual-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, gitlab } = yield* withForge(world, core, {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "mk",
          mrs: [
            readyMr("30", {
              head: "dddddddddddddddddddddddddddddddddddddddd",
              sourceBranch: "feat/switch",
              targetBranch: "main",
              approvers: [],
              required: 1,
            }),
          ],
        });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const waitTasks = yield* boardTasks(world);
        const project =
          (yield* actAs(human, { kind: "project_create", name: "SwitchApp" }, "p-1"))?.project ??
          "";
        yield* actAs(human, { kind: "manager_set", project, release: "automatic" }, "p-auto");
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Switch to manual", project },
            "t-1",
          ))?.task ?? "";
        const prod = (yield* human.start({
          project: world.project,
          id: "records-mr",
          request: "prod-1",
          input: { mr: mrUrl("30") },
          task,
        })).runId;
        yield* until(
          () => client.run({ runId: prod }),
          (one) => one?.status.status === "complete",
        );
        const rel = yield* until(
          () => client.runs({}),
          (all) => Arr.some(all, (one) => one.workflow === "release"),
        );
        const releaseRun = Arr.findFirst(rel, (one) => one.workflow === "release").pipe(
          Option.getOrThrow,
        );

        yield* actAs(human, { kind: "manager_set", project, release: "manual" }, "p-manual");

        const model = yield* gitlab.model();
        yield* gitlab.set({
          ...model,
          mrs: Arr.map(model.mrs, (one) =>
            one.iid === "30" ? { ...one, approvers: ["alice"] } : one,
          ),
        });
        yield* until(
          () => client.run({ runId: releaseRun.runId }),
          (one) => (one?.waiting.length ?? 0) === 1,
        );
        yield* human
          .runDetail({ runId: releaseRun.runId, tail: false, pages: 1, refreshMr: true })
          .pipe(Stream.take(1), Stream.runDrain);

        const views = yield* waitTasks((all) =>
          Arr.some(
            all,
            (one) =>
              one.id === task &&
              one.needs === true &&
              one.decision?.kind === "question" &&
              one.decision.shipping?.action === "merge",
          ),
        );
        const view = Arr.findFirst(views, (one) => one.id === task).pipe(Option.getOrThrow);
        expect(view.needs).toBe(true);
        expect(view.decision?.kind).toBe("question");
        expect((yield* gitlab.model()).merges ?? []).toEqual([]);

        const releaseState = yield* client.run({ runId: releaseRun.runId });
        expect(releaseState?.waiting.length).toBe(1);

        yield* actAs(human, { kind: "manager_set", project, release: "automatic" }, "p-auto-2");
        const staleTask =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Stale target", project },
            "t-2",
          ))?.task ?? "";
        const staleModel = yield* gitlab.model();
        yield* gitlab.set({
          ...staleModel,
          mrs: [
            ...staleModel.mrs,
            readyMr("31", {
              head: "3131313131313131313131313131313131313131",
              sourceBranch: "feat/stale-target",
              targetBranch: "main",
            }),
          ],
        });
        const prodStale = (yield* human.start({
          project: world.project,
          id: "records-mr",
          request: "prod-stale",
          input: { mr: mrUrl("31") },
          task: staleTask,
        })).runId;
        yield* until(
          () => client.run({ runId: prodStale }),
          (one) => one?.status.status === "complete",
        );
        const staleRel = yield* until(
          () => client.runs({}),
          (all) => Arr.filter(all, (one) => one.workflow === "release").length === 2,
        );
        const staleRun = Arr.findFirst(
          staleRel,
          (one) => one.workflow === "release" && one.runId !== releaseRun.runId,
        ).pipe(Option.getOrThrow);
        const staleWaiting = yield* until(
          () => client.run({ runId: staleRun.runId }),
          (one) => (one?.waiting.length ?? 0) > 0,
        );
        expect(staleWaiting?.waiting[0]?.name).toBe("go-1");
        expect((yield* gitlab.model()).merges ?? []).toEqual([]);
      }),
    ["records-mr.workflow.ts", "release.workflow.ts"],
  ));

test("stage, deploy and missing-claim exception still wait for the human in an automatic Project", () =>
  proves(
    "collie-auto-human-exceptions-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, gitlab } = yield* withForge(world, core, {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "mk",
          mrs: [
            readyMr("40", {
              head: "4040404040404040404040404040404040404040",
              sourceBranch: "feat/stage",
              targetBranch: "main",
            }),
            readyMr("41", {
              head: "4141414141414141414141414141414141414141",
              sourceBranch: "feat/deploy",
              targetBranch: "main",
            }),
            readyMr("42", {
              head: "4242424242424242424242424242424242424242",
              sourceBranch: "feat/unclaimed",
              targetBranch: "main",
            }),
          ],
        });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "ExceptApp" }, "p-1"))?.project ??
          "";
        yield* actAs(human, { kind: "manager_set", project, release: "automatic" }, "p-auto");

        const startProd = (iid: string, label: string) =>
          Effect.gen(function* () {
            const task =
              (yield* actAs(
                human,
                { kind: "create_task", instruction: label, project },
                `t-${iid}`,
              ))?.task ?? "";
            const run = (yield* human.start({
              project: world.project,
              id: "records-mr",
              request: `p-${iid}`,
              input: { mr: mrUrl(iid) },
              task,
            })).runId;
            yield* until(
              () => client.run({ runId: run }),
              (one) => one?.status.status === "complete",
            );
            return task;
          });

        yield* startProd("40", "Stage task");
        yield* startProd("41", "Deploy task");
        yield* startProd("42", "Unclaimed task");

        const runs = yield* until(
          () => client.runs({}),
          (all) => Arr.filter(all, (one) => one.workflow === "release").length === 3,
        );
        const rels = Arr.filter(runs, (one) => one.workflow === "release");
        yield* until(
          () => gitlab.model(),
          (m) => (m.merges ?? []).length === 1,
        );
        const waited = yield* until(
          () => Effect.forEach(rels, (one) => client.run({ runId: one.runId })),
          (states) =>
            Arr.every(states, (one) => Arr.some(one?.waiting ?? [], (w) => w.answer === null)),
        );
        const unanswered = Arr.map(waited, (one) => ({
          mr: one?.mr,
          waiting: Arr.flatMap(one?.waiting ?? [], (w) => (w.answer === null ? [w.name] : [])),
        }));
        expect(unanswered).toEqual(
          expect.arrayContaining([
            { mr: `mr:${PROJECT_PATH}!40`, waiting: ["go-1"] },
            { mr: `mr:${PROJECT_PATH}!41`, waiting: ["production"] },
            { mr: `mr:${PROJECT_PATH}!42`, waiting: ["go-1.unclaimed"] },
          ]),
        );
        const deployRun = Arr.findFirst(waited, (one) => one?.mr === `mr:${PROJECT_PATH}!41`).pipe(
          Option.getOrThrow,
        );
        const autoGo = Arr.findFirst(deployRun?.waiting ?? [], (w) => w.name === "go-1").pipe(
          Option.getOrUndefined,
        );
        expect(autoGo?.answer).toBe("Release");
        expect(autoGo?.by).toBe("host");
        expect(Arr.map((yield* gitlab.model()).merges ?? [], (one) => one.key)).toEqual([
          `${PROJECT_PATH}!41`,
        ]);
      }),
    ["records-mr.workflow.ts", "release.workflow.ts"],
  ));

test("filters exclude drafts, autoMerge, Shared branch targets and external blockers, races + restart keep one Release Run per MR, and failed attempt shows recovery action", () =>
  proves(
    "collie-auto-filters-and-race-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, hostEnv } = yield* withForge(world, core, {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "mk",
          mrs: [
            readyMr("50", {
              head: "5050505050505050505050505050505050505050",
              sourceBranch: "feat/draft",
              targetBranch: "main",
              draft: true,
            }),
            readyMr("51", {
              head: "5151515151515151515151515151515151515151",
              sourceBranch: "feat/automerge",
              targetBranch: "main",
              autoMerge: true,
            }),
            readyMr("52", {
              head: "5252525252525252525252525252525252525252",
              sourceBranch: "feat/external-blocker",
              targetBranch: "feat/not-in-set",
            }),
            readyMr("53", {
              head: "5353535353535353535353535353535353535353",
              sourceBranch: "feat/race",
              targetBranch: "main",
              approvers: [],
              required: 1,
            }),
            readyMr("54", {
              head: "5454545454545454545454545454545454545454",
              sourceBranch: "feat/fail",
              targetBranch: "main",
            }),
            readyMr("55", {
              head: "5555555555555555555555555555555555555555",
              sourceBranch: "feat/into-shared",
              targetBranch: "feature/shared-work",
            }),
          ],
        });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const waitTasks = yield* boardTasks(world);
        const project =
          (yield* actAs(human, { kind: "project_create", name: "FilterApp" }, "p-1"))?.project ??
          "";
        yield* actAs(
          human,
          { kind: "project_set_repository", project, repository: PROJECT_PATH },
          "p-repo",
        );
        yield* actAs(
          human,
          {
            kind: "project_shared_branch",
            project,
            name: "Shared work",
            branch: "feature/shared-work",
          },
          "p-shared",
        );
        yield* actAs(human, { kind: "manager_set", project, release: "automatic" }, "p-auto");
        const task =
          (yield* actAs(human, { kind: "create_task", instruction: "Filters", project }, "t-1"))
            ?.task ?? "";

        const manual = yield* human.start({
          project: world.project,
          id: "release",
          request: "manual-53",
          input: { mr: mrUrl("53") },
          task,
        });
        const duplicateManual = yield* Effect.exit(
          human.start({
            project: world.project,
            id: "release",
            request: "manual-53-second",
            input: { mr: mrUrl("53") },
            task,
          }),
        );
        expect(duplicateManual._tag).toBe("Failure");
        for (const iid of ["50", "51", "52", "53", "55"]) {
          const id = (yield* human.start({
            project: world.project,
            id: "records-mr",
            request: `prod-${iid}`,
            input: { mr: mrUrl(iid) },
            task,
          })).runId;
          yield* until(
            () => client.run({ runId: id }),
            (one) => one?.status.status === "complete",
          );
        }

        const failTask =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Fail recovery", project },
            "t-fail",
          ))?.task ?? "";
        const prodFail = (yield* human.start({
          project: world.project,
          id: "records-mr",
          request: "prod-54",
          input: { mr: mrUrl("54") },
          task: failTask,
        })).runId;
        yield* until(
          () => client.run({ runId: prodFail }),
          (one) => one?.status.status === "complete",
        );

        const started = yield* until(
          () => client.runs({}),
          (all) => Arr.some(all, (one) => one.workflow === "release" && one.runId !== manual.runId),
        );
        const failedRun = Arr.findFirst(
          started,
          (one) => one.workflow === "release" && one.runId !== manual.runId,
        ).pipe(Option.getOrThrow);
        yield* until(
          () => client.run({ runId: failedRun.runId }),
          (one) => one?.status.status === "failed",
        );

        const boardWithFailed = yield* waitTasks((all) =>
          Arr.some(all, (one) => one.id === failTask && one.state === "failed"),
        );
        const failedCard = Arr.findFirst(boardWithFailed, (one) => one.id === failTask).pipe(
          Option.getOrThrow,
        );
        expect(failedCard.state).toBe("failed");
        expect(Arr.some(failedCard.offers ?? [], (one) => one.id === "release-again")).toBe(true);

        yield* stopHost(world.state);
        const restarted = yield* connect(world.state, { hostEnv });
        yield* Effect.sleep("250 millis");
        const afterRestart = yield* restarted.runs({});
        expect(Arr.filter(afterRestart, (one) => one.workflow === "release").length).toBe(2);

        const afterDoor = yield* doorAs(world, { frontDoor: "desktop" });
        const report = yield* afterDoor.manager({ project });
        const startLogs = Arr.filter(
          report.log?.entries ?? [],
          (one) => one.act?.kind === "release_start",
        );
        expect(startLogs.length).toBe(1);
      }),
    ["records-mr.workflow.ts", "release.workflow.ts"],
  ));

test("pending automatic release claim with no admitted Run is recovered after restart, and tag outcome is logged", () =>
  proves(
    "collie-auto-pending-recovery-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, hostEnv } = yield* withForge(world, core, {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "mk",
          mrs: [
            readyMr("60", {
              head: "6060606060606060606060606060606060606060",
              sourceBranch: "feat/tag-check",
              targetBranch: "main",
            }),
          ],
        });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "RecoverApp" }, "p-1"))?.project ??
          "";
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Recover pending", project },
            "t-1",
          ))?.task ?? "";
        const prod = (yield* human.start({
          project: world.project,
          id: "records-mr",
          request: "prod-60",
          input: { mr: mrUrl("60") },
          task,
        })).runId;
        yield* until(
          () => client.run({ runId: prod }),
          (one) => one?.status.status === "complete",
        );
        yield* actAs(human, { kind: "manager_set", project, release: "automatic" }, "p-auto");
        yield* stopHost(world.state);

        const mrKey = `${PROJECT_PATH}!60`;
        const pendingRequest = `auto-release:${task}:${mrKey}`;
        const db = new Database(`${world.state}/host.db`);
        db.run(`DELETE FROM collie_release_claims WHERE mr = ?`, [mrKey]);
        db.run(
          `INSERT INTO collie_release_claims (mr, project, task, request, run_id, policy, created_at)
           VALUES (?, ?, ?, ?, NULL, 'automatic', ?)`,
          [mrKey, project, task, pendingRequest, "2026-12-16T00:00:00Z"],
        );
        db.close();

        const restarted = yield* connect(world.state, { hostEnv });
        const recovered = yield* until(
          () => restarted.runs({}),
          (all) => Arr.some(all, (one) => one.workflow === "release"),
        );
        const releaseRun = Arr.findFirst(recovered, (one) => one.workflow === "release").pipe(
          Option.getOrThrow,
        );
        yield* until(
          () => restarted.run({ runId: releaseRun.runId }),
          (one) => one?.status.status === "complete" || one?.status.status === "failed",
        );

        const checkDb = new Database(`${world.state}/host.db`, { readonly: true });
        const bound = checkDb
          .query<{ readonly run_id: string | null; readonly request: string }, [string]>(
            `SELECT run_id, request FROM collie_release_claims WHERE mr = ?`,
          )
          .get(mrKey);
        checkDb.close();
        expect(bound?.request).toBe(pendingRequest);
        expect(bound?.run_id).toBe(releaseRun.runId);

        const afterDoor = yield* doorAs(world, { frontDoor: "desktop" });
        const report = yield* afterDoor.manager({ project });
        const entries = report.log?.entries ?? [];
        const recoveredStart = Option.getOrUndefined(
          Arr.findFirst(
            entries,
            (one) => one.act?.kind === "release_start" && one.receipt?.request === pendingRequest,
          ),
        );
        expect(recoveredStart).toBeDefined();
        expect(recoveredStart?.evidence).toContain(`run:${prod}`);
        expect(recoveredStart?.evidence).toContain(
          `mr:${mrKey}@6060606060606060606060606060606060606060`,
        );
        expect(Arr.some(entries, (one) => one.act?.kind === "release_merge")).toBe(true);
        expect(Arr.some(entries, (one) => one.act?.kind === "release_tag")).toBe(true);
      }),
    ["records-mr.workflow.ts", "release.workflow.ts"],
  ));

test("switching policy to manual after automatic Go and before merge refuses the merge", () =>
  proves(
    "collie-auto-flip-before-merge-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, gitlab } = yield* withForge(world, core, {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "mk",
          mrs: [
            readyMr("70", {
              head: "7070707070707070707070707070707070707070",
              sourceBranch: "feat/flip-before-merge",
              targetBranch: "main",
            }),
          ],
        });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "FlipApp" }, "p-1"))?.project ?? "";
        yield* actAs(human, { kind: "manager_set", project, release: "automatic" }, "p-auto");
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Flip before merge", project },
            "t-1",
          ))?.task ?? "";
        const prod = (yield* human.start({
          project: world.project,
          id: "records-mr",
          request: "prod-70",
          input: { mr: mrUrl("70") },
          task,
        })).runId;
        yield* until(
          () => client.run({ runId: prod }),
          (one) => one?.status.status === "complete",
        );
        const started = yield* until(
          () => client.runs({}),
          (all) => Arr.some(all, (one) => one.workflow === "release"),
        );
        const releaseRun = Arr.findFirst(started, (one) => one.workflow === "release").pipe(
          Option.getOrThrow,
        );
        yield* until(
          () => client.run({ runId: releaseRun.runId }),
          (one) =>
            Arr.some(one?.waiting ?? [], (w) => w.name === "before-merge" && w.answer === null),
        );
        yield* actAs(human, { kind: "manager_set", project, release: "manual" }, "p-manual");
        yield* actAs(
          human,
          {
            kind: "answer",
            run: releaseRun.runId,
            choiceId: "before-merge",
            answer: "Continue",
          },
          "ans-continue",
        );
        const finished = yield* until(
          () => client.run({ runId: releaseRun.runId }),
          (one) => one?.status.status === "complete" || one?.status.status === "failed",
        );
        expect(finished?.status.status).toBe("failed");
        expect((yield* gitlab.model()).merges ?? []).toEqual([]);

        const report = yield* human.manager({ project });
        const mergeEntry = Option.getOrUndefined(
          Arr.findFirst(report.log?.entries ?? [], (one) => one.act?.kind === "release_merge"),
        );
        expect(mergeEntry?.receipt?.state).toBe("refused");
        expect(mergeEntry?.why).toContain("manual");
      }),
    ["records-mr.workflow.ts", "release.workflow.ts"],
  ));

test("automatic Go respects an already-recorded human Finish answer and merges nothing", () =>
  proves(
    "collie-auto-respects-human-finish-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, gitlab, hostEnv } = yield* withForge(world, core, {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "mk",
          mrs: [
            readyMr("80", {
              head: "8080808080808080808080808080808080808080",
              sourceBranch: "feat/human-finish",
              targetBranch: "main",
              approvers: [],
              required: 1,
            }),
          ],
        });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "FinishApp" }, "p-1"))?.project ??
          "";
        yield* actAs(human, { kind: "manager_set", project, release: "automatic" }, "p-auto");
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Human finish", project },
            "t-1",
          ))?.task ?? "";
        const prod = (yield* human.start({
          project: world.project,
          id: "records-mr",
          request: "prod-80",
          input: { mr: mrUrl("80") },
          task,
        })).runId;
        yield* until(
          () => client.run({ runId: prod }),
          (one) => one?.status.status === "complete",
        );
        const started = yield* until(
          () => client.runs({}),
          (all) => Arr.some(all, (one) => one.workflow === "release"),
        );
        const releaseRun = Arr.findFirst(started, (one) => one.workflow === "release").pipe(
          Option.getOrThrow,
        );
        yield* until(
          () => client.run({ runId: releaseRun.runId }),
          (one) => Arr.some(one?.waiting ?? [], (w) => w.name === "go-1" && w.answer === null),
        );
        yield* stopHost(world.state);

        yield* gitlab.set({
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "mk",
          mrs: [
            readyMr("80", {
              head: "8080808080808080808080808080808080808080",
              sourceBranch: "feat/human-finish",
              targetBranch: "main",
            }),
          ],
        });
        const db = new Database(`${world.state}/host.db`);
        db.run(
          `UPDATE collie_decisions
           SET answer = 'Finish', request = 'human-finish-80', answerer = '{"origin":"desktop","requestId":"human-finish-80"}'
           WHERE run = ? AND decision = 'go-1'`,
          [releaseRun.runId],
        );
        db.close();

        const restarted = yield* connect(world.state, { hostEnv });
        const finished = yield* until(
          () => restarted.run({ runId: releaseRun.runId }),
          (one) => one?.status.status === "complete" || one?.status.status === "failed",
        );
        expect(finished?.status).toMatchObject({ status: "complete" });
        expect((yield* gitlab.model()).merges ?? []).toEqual([]);
        const afterDoor = yield* doorAs(world, { frontDoor: "desktop" });
        const report = yield* afterDoor.manager({ project });
        expect(
          Arr.filter(report.log?.entries ?? [], (one) => one.act?.kind === "release_go"),
        ).toEqual([]);
      }),
    ["records-mr.workflow.ts", "release.workflow.ts"],
  ));

test("automatic release excludes an MR targeting a Shared branch even when its target branch has a candidate MR to main", () =>
  proves(
    "collie-auto-shared-branch-target-",
    (world, core) =>
      Effect.gen(function* () {
        yield* setupSharedRepo(world);
        const { client, gitlab } = yield* withForge(world, core, {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "mk",
          mrs: [
            readyMr("56", {
              head: "5656565656565656565656565656565656565656",
              sourceBranch: "feature/shared-work",
              targetBranch: "main",
            }),
            readyMr("55", {
              head: "5555555555555555555555555555555555555555",
              sourceBranch: "feat/into-shared",
              targetBranch: "feature/shared-work",
            }),
          ],
        });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "SharedApp" }, "p-1"))?.project ??
          "";
        const setRepo = yield* actAs(
          human,
          { kind: "project_set_repository", project, repository: PROJECT_PATH },
          "p-repo",
        );
        expect(setRepo?.state).toBe("applied");
        const setShared = yield* actAs(
          human,
          {
            kind: "project_shared_branch",
            project,
            name: "Shared work",
            branch: "feature/shared-work",
          },
          "p-shared",
        );
        expect(setShared?.state).toBe("applied");
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Shared target", project },
            "t-1",
          ))?.task ?? "";
        for (const iid of ["56", "55"]) {
          const id = (yield* human.start({
            project: world.project,
            id: "records-mr",
            request: `prod-${iid}`,
            input: { mr: mrUrl(iid) },
            task,
          })).runId;
          yield* until(
            () => client.run({ runId: id }),
            (one) => one?.status.status === "complete",
          );
        }
        yield* actAs(human, { kind: "manager_set", project, release: "automatic" }, "p-auto");
        const started = yield* until(
          () => client.runs({}),
          (all) => Arr.some(all, (one) => one.workflow === "release"),
        );
        const releaseRun = Arr.findFirst(started, (one) => one.workflow === "release").pipe(
          Option.getOrThrow,
        );
        yield* until(
          () => client.run({ runId: releaseRun.runId }),
          (one) => one?.status.status === "complete" || one?.status.status === "failed",
        );
        expect(Arr.map((yield* gitlab.model()).merges ?? [], (one) => one.key)).toEqual([
          `${PROJECT_PATH}!56`,
        ]);

        const report = yield* human.manager({ project });
        const startEntry = Option.getOrUndefined(
          Arr.findFirst(report.log?.entries ?? [], (one) => one.act?.kind === "release_start"),
        );
        expect(startEntry?.act?.kind === "release_start" ? startEntry.act.mrs : []).toEqual([
          `${PROJECT_PATH}!56`,
        ]);

        const checkDb = new Database(`${world.state}/host.db`, { readonly: true });
        const sharedClaim = checkDb
          .query<{ readonly mr: string }, [string]>(
            `SELECT mr FROM collie_release_claims WHERE mr = ?`,
          )
          .get(`${PROJECT_PATH}!55`);
        checkDb.close();
        expect(sharedClaim).toBeNull();
      }),
    ["records-mr.workflow.ts", "release.workflow.ts"],
  ));

test("recovered automatic release claim with an already-admitted Run row logs release_start in the Manager log", () =>
  proves(
    "collie-auto-admitted-recovery-log-",
    (world, core) =>
      Effect.gen(function* () {
        const { client, hostEnv } = yield* withForge(world, core, {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "mk",
          mrs: [
            readyMr("61", {
              head: "6161616161616161616161616161616161616161",
              sourceBranch: "feat/admitted-recovery",
              targetBranch: "main",
            }),
          ],
        });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const project =
          (yield* actAs(human, { kind: "project_create", name: "AdmittedRecoverApp" }, "p-1"))
            ?.project ?? "";
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Recover admitted", project },
            "t-1",
          ))?.task ?? "";
        const prod = (yield* human.start({
          project: world.project,
          id: "records-mr",
          request: "prod-61",
          input: { mr: mrUrl("61") },
          task,
        })).runId;
        yield* until(
          () => client.run({ runId: prod }),
          (one) => one?.status.status === "complete",
        );
        yield* actAs(human, { kind: "manager_set", project, release: "automatic" }, "p-auto");
        const started = yield* until(
          () => client.runs({}),
          (all) => Arr.some(all, (one) => one.workflow === "release"),
        );
        const releaseRun = Arr.findFirst(started, (one) => one.workflow === "release").pipe(
          Option.getOrThrow,
        );
        yield* until(
          () => client.run({ runId: releaseRun.runId }),
          (one) => one?.status.status === "complete" || one?.status.status === "failed",
        );
        yield* stopHost(world.state);

        const mrKey = `${PROJECT_PATH}!61`;
        const db = new Database(`${world.state}/host.db`);
        const claimRow = db
          .query<{ readonly request: string }, [string]>(
            `SELECT request FROM collie_release_claims WHERE mr = ?`,
          )
          .get(mrKey);
        expect(claimRow).not.toBeNull();
        db.run(`UPDATE collie_release_claims SET run_id = NULL WHERE mr = ?`, [mrKey]);
        db.run(`DELETE FROM collie_manager_log WHERE project = ? AND request = ?`, [
          project,
          claimRow!.request,
        ]);
        db.close();

        yield* connect(world.state, { hostEnv });
        const afterDoor = yield* doorAs(world, { frontDoor: "desktop" });
        const bound = yield* until(
          () =>
            Effect.sync(() => {
              const ro = new Database(`${world.state}/host.db`, { readonly: true });
              const row = ro
                .query<{ readonly run_id: string | null }, [string]>(
                  `SELECT run_id FROM collie_release_claims WHERE mr = ?`,
                )
                .get(mrKey);
              ro.close();
              return row;
            }),
          (row) => row?.run_id === releaseRun.runId,
        );
        expect(bound?.run_id).toBe(releaseRun.runId);

        const report = yield* afterDoor.manager({ project });
        const recoveredStart = Option.getOrUndefined(
          Arr.findFirst(
            report.log?.entries ?? [],
            (one) =>
              one.act?.kind === "release_start" && one.receipt?.request === claimRow!.request,
          ),
        );
        expect(recoveredStart).toBeDefined();
        expect(recoveredStart?.run).toBe(releaseRun.runId);
        expect(recoveredStart?.evidence).toContain(`run:${prod}`);
        expect(recoveredStart?.evidence).toContain(
          `mr:${mrKey}@6161616161616161616161616161616161616161`,
        );
      }),
    ["records-mr.workflow.ts", "release.workflow.ts"],
  ));

test("recovery sweep preserves a live in-flight manual pending claim and deletes only abandoned ones", () =>
  runEffect(
    Effect.scoped(
      Effect.gen(function* () {
        const rig = yield* Rig.make();
        yield* Effect.addFinalizer(() => rig.close().pipe(Effect.ignore));
        const env = rig.pluginEnv({ COLLIE_ROOT: new URL("../", import.meta.url).pathname });
        const dir = env.stateDir;
        const claimed = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        yield* git(rig.projectDir, "init", "-b", "main");
        yield* commit(rig.projectDir, "README.md", "init\n", "init");
        const foundation = foundationLayer({ dir, userDir: rig.userDir });
        const latchedStore = Layer.effect(Store)(
          Effect.gen(function* () {
            const real = yield* Store;
            return {
              ...real,
              claimRelease: (rows) =>
                real
                  .claimRelease(rows)
                  .pipe(
                    Effect.tap(() =>
                      Arr.some(rows, (row) => row.request === "manual-live-req")
                        ? Deferred.succeed(claimed, undefined).pipe(
                            Effect.andThen(Deferred.await(proceed)),
                          )
                        : Effect.void,
                    ),
                  ),
            };
          }),
        );
        yield* Effect.gen(function* () {
          const registry = yield* Registry;
          const store = yield* Store;
          const hosted = yield* Effect.context<HostServices>();
          const liveMr = `${PROJECT_PATH}!91`;
          const abandonedMr = `${PROJECT_PATH}!92`;
          yield* store.claimRelease([
            {
              mr: abandonedMr,
              project: "project-live",
              task: "task-live",
              request: "manual-abandoned-req",
              run_id: null,
              policy: "manual",
              created_at: "2026-12-16T00:00:00Z",
            },
          ]);
          const generation = yield* registry.load(
            new URL("./fixtures/workflows/release.workflow.ts", import.meta.url).pathname,
          );
          const starting = yield* Effect.forkChild(
            registry
              .start({
                generation,
                request: "manual-live-req",
                project: rig.projectDir,
                input: { mr: `mr:${liveMr}` },
                handsOver: true,
              })
              .pipe(Effect.tapCause((cause) => Deferred.die(claimed, cause))),
          );
          yield* Deferred.await(claimed);
          const sweep = autoReleaseOver(registry, store, env, hosted);
          yield* sweep([]);
          const liveClaims = yield* store.releaseClaims([liveMr]);
          const abandonedClaims = yield* store.releaseClaims([abandonedMr]);
          expect(Arr.map(liveClaims, (one) => one.request)).toEqual(["manual-live-req"]);
          expect(liveClaims[0]?.run_id).toBeNull();
          expect(abandonedClaims).toEqual([]);

          yield* Deferred.succeed(proceed, undefined);
          const started = yield* Fiber.join(starting);
          const boundClaims = yield* store.releaseClaims([liveMr]);
          expect(boundClaims[0]?.run_id).toBe(started.runId);
          expect(registry.releaseStartInFlight("manual-live-req")).toBe(false);
        }).pipe(
          Effect.provide(
            registryLayer(dir, { placing: { herdr: new Herdr(env), env } }).pipe(
              Layer.provideMerge(
                agentsLayer({
                  dir,
                  env,
                  herdr: new Herdr(env),
                  harness: "claude",
                  model: "opus",
                  permissions: "auto",
                  compactAtTokens: 0,
                  pollMs: 20,
                  collectMs: 60_000,
                }),
              ),
              Layer.provideMerge(latchedStore.pipe(Layer.provideMerge(foundation))),
            ),
          ),
        );
      }),
    ),
  ));
