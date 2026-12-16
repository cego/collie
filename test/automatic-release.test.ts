import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Stream, SubscriptionRef } from "effect";
import type { Action } from "../src/actions";
import type { TaskView } from "../src/board-model";
import { connect, frontDoor, socketOf } from "../src/host";
import { stopHost, until } from "./support/host";
import { FakeBin } from "./support/bin";
import { forgeOnPath, serveForges } from "./support/forge";
import type { FakeMr, ForgeModel } from "./support/forge";
import { proves } from "./support/world";
import type { World } from "./support/world";
import { hostEnvOf } from "./manager.test-utils";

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
          Arr.some(all, (one) => one.id === task && (one.mrs?.length ?? 0) === 2),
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
          ],
        });
        const human = yield* doorAs(world, { frontDoor: "desktop" });
        const waitTasks = yield* boardTasks(world);
        const project =
          (yield* actAs(human, { kind: "project_create", name: "FilterApp" }, "p-1"))?.project ??
          "";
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
        for (const iid of ["50", "51", "52", "53"]) {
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
