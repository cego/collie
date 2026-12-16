import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Schema } from "effect";
import { stringifyJson } from "../src/json";
import { BoardMessage } from "../src/board-model";
import { Wired } from "../src/publication";
import type { Action } from "../src/actions";
import { connect, frontDoor, socketOf } from "../src/host";
import { hostInstallation } from "../src/project";
import { FakeBin } from "./support/bin";
import { forgeOnPath, serveForges } from "./support/forge";
import type { FakeMr, ForgeModel } from "./support/forge";
import { until } from "./support/host";
import { registerAgent } from "../src/registry";
import { recordsAt } from "./support/records";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";
import { hostEnvOf, sendsTo } from "./manager.test-utils";
import { acted, commit, created, git, shop } from "./shared-branches.test-utils";
import type { FakeHc } from "./support/fake-hc";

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

const managerVoice = (installation: string, project: string) =>
  ({
    frontDoor: "agent",
    project: { installation, id: project },
  }) satisfies Voice;

const SHARED = "feature/checkout-v2";
const OTHER_SHARED = "feature/search";
const UNIT = '[{"name":"unit","executable":"true","argv":[],"cwd":"worktree"}]';
const mrUrl = (iid: string) => `https://github.com/cego/shop/pull/${iid}`;

const boardMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardMessage));
const snapshotOf = (door: Door) =>
  door.boardFresh().pipe(
    Effect.flatMap((first) =>
      Option.match(Schema.decodeUnknownOption(Wired)(first), {
        onNone: () => Effect.succeed(first),
        onSome: (wired) => boardMessage(wired.wire),
      }),
    ),
    Effect.filterOrElse(
      (message) => message._tag === "Snapshot",
      () => Effect.die(new Error("the host sent no board")),
    ),
    Effect.orDie,
  );

const cardOf = (door: Door, runId: string) =>
  Effect.map(snapshotOf(door), (snapshot) =>
    Option.getOrUndefined(Arr.findFirst(snapshot.tasks, (one) => one.runs.includes(runId))),
  );

const pushBranch = (checkout: string, base: string, branch: string, file: string) =>
  Effect.gen(function* () {
    yield* git(checkout, "checkout", "-q", "-B", branch, `origin/${base}`);
    const sha = yield* commit(checkout, file, `change ${file}\n`, `Add ${file}`);
    yield* git(checkout, "push", "-q", "origin", `${branch}:${branch}`);
    yield* git(checkout, "checkout", "-q", "master");
    return sha;
  }).pipe(Effect.orDie);

const APPROVED_REVIEW = [
  { id: 1, author: "alice", state: "APPROVED" as const, at: "2026-12-16T10:00:00Z" },
];

const readyMr = (
  iid: string,
  targetBranch: string,
  sourceBranch: string,
  head: string,
  overrides: Partial<FakeMr> = {},
) =>
  ({
    project: "github.com/cego/shop",
    iid,
    state: "open",
    targetBranch,
    sourceBranch,
    head,
    title: `Change ${iid}`,
    author: "mk",
    approved: true,
    approvers: ["alice"],
    reviews: APPROVED_REVIEW,
    required: 1,
    mergeable: "yes",
    checks: [{ name: "ci", state: "passed" }],
    ...overrides,
  }) satisfies FakeMr;

const mergeWorld = Effect.fn("test.mergeWorld")(function* (
  world: World,
  core: FakeHc,
  buildMrs: (
    checkout: string,
  ) => Effect.Effect<ReadonlyArray<FakeMr>, never, FileSystem.FileSystem>,
  modelOverrides: Partial<ForgeModel> = {},
  envOverrides: Readonly<Record<string, string>> = {},
) {
  const { checkout, origin } = yield* shop(world);
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(`${checkout}/.collie`, { recursive: true });
  yield* fs.writeFileString(`${checkout}/.collie/verify.json`, UNIT);
  yield* git(checkout, "add", ".collie/verify.json");
  yield* git(checkout, "commit", "-q", "-m", "Name the shop's Checks");
  yield* git(checkout, "push", "-q", "origin", "master");
  yield* git(checkout, "remote", "add", "upstream", "git@github.com:cego/shop.git");
  yield* fs.makeDirectory(`${world.config}/verify/github.com/cego`, { recursive: true });
  yield* fs.writeFileString(`${world.config}/verify/github.com/cego/shop.json`, UNIT);
  yield* fs.makeDirectory(`${world.home}/.config/helle`, { recursive: true });
  yield* fs.writeFileString(`${world.home}/.config/helle/env`, "HELLE_API_TOKEN=fixture-token\n");
  yield* fs.writeFileString(
    `${world.home}/outputs.json`,
    stringifyJson(
      Arr.makeBy(10, () => ({
        verdict: "clean",
        is_package: true,
        applications: [],
      })),
    ),
  );
  for (const shipped of ["release", "revert-merge"]) {
    yield* fs.writeFileString(
      `${world.user}/${shipped}.workflow.ts`,
      `export { default } from "${import.meta.dir}/../workflows/${shipped}.workflow.ts";\n`,
    );
  }
  const bin = yield* Effect.acquireRelease(FakeBin.make(`${world.home}/bin`), (made) =>
    made.restore(),
  );
  const initialModel: ForgeModel = {
    installed: true,
    loggedIn: ["github.com"],
    login: "mk",
    defaultBranch: "master",
    reviewsRequired: { classic: 1 },
    mrs: [],
    ...modelOverrides,
  };
  const forge = yield* forgeOnPath(bin, "github", initialModel);
  const api = yield* serveForges(forge);
  const helle = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        fetch: (req) => {
          const pathname = new URL(req.url).pathname;
          if (Str.endsWith("/projects")(pathname)) {
            return Response.json([]);
          }
          return Response.json({ user_id: "mk" });
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  );
  yield* bin.restore();
  const hostEnv = {
    ...hostEnvOf(world, core),
    HOME: world.home,
    COLLIE_STATE_DIR: world.state,
    PATH: `${bin.dir}:${Bun.env.PATH}`,
    COLLIE_FORGE_API: api,
    COLLIE_HELLE_URL: `http://127.0.0.1:${helle.port}`,
    HELLE_ENV_FILE: `${world.home}/.config/helle/env`,
    COLLIE_HOST_MERGES_EVERY: "150 millis",
    COLLIE_HOST_REVIEW_POLL: "100 millis",
    COLLIE_RELEASE_MERGE_SPACING: "10 millis",
    ...envOverrides,
  };
  const client = yield* connect(world.state, { hostEnv });
  const installation = (yield* hostInstallation(world.state)) ?? "";
  const human = yield* doorAs(world, { frontDoor: "desktop", from: { client: "mk-pc" } });
  const project = yield* created(human, "Shop", "github.com/cego/shop");
  expect(
    (yield* acted(
      human,
      { kind: "project_shared_branch", project, name: "Checkout v2" },
      "share-checkout",
    ))?.state,
  ).toBe("applied");

  const mrs = yield* buildMrs(checkout);
  yield* forge.set({ ...initialModel, mrs: [...mrs] });

  const manager = yield* doorAs(world, managerVoice(installation, project));
  return {
    checkout,
    origin,
    forge,
    hostEnv,
    client,
    installation,
    human,
    manager,
    project,
  };
});

test("the Manager's Merge on a shared-branch MR with default merge_shared lands with no question asked, records the grant go line, writes one Manager log entry and TaskView.target.merge, and manager_undo starts revert-merge once", () =>
  proves(
    "collie-manager-merge-own-",
    (world, core) =>
      Effect.gen(function* () {
        let provedHead = "";
        const { checkout, forge, client, human, manager, project } = yield* mergeWorld(
          world,
          core,
          (cwd) =>
            Effect.gen(function* () {
              provedHead = yield* pushBranch(cwd, SHARED, "mk/713", "pay.ts");
              return [readyMr("713", SHARED, "mk/713", provedHead)];
            }),
        );
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Ship checkout pay", project },
            "t-1",
          ))?.task ?? "";
        const started = yield* actAs(
          manager,
          {
            kind: "start",
            workflow: "release",
            workspace: checkout,
            task,
            inputs: { mr: mrUrl("713"), ship: "merge" },
          },
          "m-merge-1",
        );
        expect({ state: started?.state, note: started?.note }).toMatchObject({ state: "applied" });
        const runId = started?.run ?? "";

        const ended = yield* until(
          () => client.run({ runId }),
          (view) =>
            view?.status.status === "complete" ||
            view?.status.status === "failed" ||
            (view?.waiting.length ?? 0) > 0 ||
            view?.awaiting !== null ||
            view?.parked !== null,
          world.state,
        );
        expect({
          status: ended?.status,
          waiting: ended?.waiting,
          awaiting: ended?.awaiting,
          parked: ended?.parked,
        }).toMatchObject({ status: { status: "complete" } });

        const model = yield* forge.model();
        expect(model.merges ?? []).toHaveLength(1);
        expect(model.merges?.[0]?.sha).toBe(provedHead);

        expect(ended?.waiting ?? []).toEqual([]);
        const runRecord = yield* human.read({
          tool: "collie_run",
          input: { run: runId, ref: "log" },
        });
        expect(runRecord).toContain(
          `go 1: the Project Manager's grant to merge into ${SHARED} is the go, so nobody was asked`,
        );

        const log = (yield* human.manager({ project })).log;
        const mergeEntries = Arr.filter(log?.entries ?? [], (one) => one.grant === "merge_shared");
        expect(mergeEntries).toHaveLength(1);
        const entry = mergeEntries[0]!;
        expect(entry.title).toContain("713");
        expect(entry.title).toContain(SHARED);
        expect(entry.run).toBe(runId);
        expect(entry.receipt?.head).toBe(provedHead);
        expect(entry.receipt?.sha).toBeTruthy();
        expect(entry.evidence.length).toBeGreaterThan(0);
        expect(entry.undo?.label).toBe("Revert the merge");

        const card = yield* until(
          () => cardOf(human, runId),
          (seen) => seen?.target?.merge !== undefined,
          world.state,
        );
        expect(card?.target?.merge).toEqual({
          by: "manager",
          entry: entry.id,
          at: entry.at,
          sha: entry.receipt?.sha ?? "",
        });

        const undone = yield* actAs(
          human,
          { kind: "manager_undo", project, entry: entry.id },
          "undo-1",
        );
        expect(undone?.state).toBe("applied");
        const revertRunId = undone?.run ?? "";
        expect(revertRunId).not.toBe("");
        const revertRow = yield* client.run({ runId: revertRunId });
        expect(revertRow?.workflow).toBe("revert-merge");
        expect(revertRow?.task).toBe(task);

        const secondUndo = yield* actAs(
          human,
          { kind: "manager_undo", project, entry: entry.id },
          "undo-2",
        );
        expect(secondUndo?.state).toBe("failed");
      }).pipe(Effect.orDie),
    [],
  ));

test("with merge_shared: ask, the Manager's Merge asks mk for the Go and records no merge until a human answers", () =>
  proves(
    "collie-manager-merge-ask-",
    (world, core) =>
      Effect.gen(function* () {
        let provedHead = "";
        const { checkout, forge, hostEnv, client, human, manager, project } = yield* mergeWorld(
          world,
          core,
          (cwd) =>
            Effect.gen(function* () {
              provedHead = yield* pushBranch(cwd, SHARED, "mk/714", "ask.ts");
              return [readyMr("714", SHARED, "mk/714", provedHead)];
            }),
        );
        const narrowed = yield* collie(
          world,
          ["project", "manager", project, "--grant", "merge_shared=ask"],
          hostEnv,
        );
        expect(narrowed.envelope.ok).toBe(true);

        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Ask on merge", project },
            "t-ask",
          ))?.task ?? "";
        const started = yield* actAs(
          manager,
          {
            kind: "start",
            workflow: "release",
            workspace: checkout,
            task,
            inputs: { mr: mrUrl("714"), ship: "merge" },
          },
          "m-merge-ask",
        );
        expect({ state: started?.state, note: started?.note }).toMatchObject({ state: "applied" });
        const runId = started?.run ?? "";

        const waiting = yield* until(
          () => client.run({ runId }),
          (view) => (view?.waiting.length ?? 0) > 0,
          world.state,
        );
        const openDecision = waiting!.waiting[0]!;
        expect(openDecision.prompt).toContain("Merge");
        expect((yield* forge.model()).merges ?? []).toEqual([]);

        const answered = yield* human.answer({
          runId,
          decision: openDecision.name,
          value: "Merge",
          request: "h-go-1",
        });
        expect(answered.fresh).toBe(true);

        const ended = yield* until(
          () => client.run({ runId }),
          (view) => view?.status.status === "complete" || view?.status.status === "failed",
          world.state,
        );
        expect(ended?.status).toMatchObject({ status: "complete" });
        expect((yield* forge.model()).merges ?? []).toHaveLength(1);
      }).pipe(Effect.orDie),
    [],
  ));

test("while the stand-in wants an approval nothing merges; when it arrives the merge lands on the next forge read with no Delivery to the Manager", () =>
  proves(
    "collie-manager-merge-approval-",
    (world, core) =>
      Effect.gen(function* () {
        let provedHead = "";
        const { checkout, forge, client, human, manager, project } = yield* mergeWorld(
          world,
          core,
          (cwd) =>
            Effect.gen(function* () {
              provedHead = yield* pushBranch(cwd, SHARED, "mk/715", "wait.ts");
              return [
                readyMr("715", SHARED, "mk/715", provedHead, {
                  approved: false,
                  approvers: [],
                  reviews: [],
                  required: 1,
                }),
              ];
            }),
        );
        const terminal = `collie-manager-${project}`;
        core.reportedOnly([terminal]);
        yield* actAs(human, { kind: "manager_open", project }, "open-mgr");
        yield* core.report(terminal, "idle");
        const sentBefore = (yield* sendsTo(core, terminal)).length;

        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Wait for approval", project },
            "t-wait",
          ))?.task ?? "";
        const started = yield* actAs(
          manager,
          {
            kind: "start",
            workflow: "release",
            workspace: checkout,
            task,
            inputs: { mr: mrUrl("715"), ship: "merge" },
          },
          "m-merge-wait",
        );
        const runId = started?.run ?? "";

        yield* until(
          () => cardOf(human, runId),
          (seen) => seen?.approval !== undefined,
          world.state,
        );
        expect((yield* forge.model()).merges ?? []).toEqual([]);

        const current = yield* forge.model();
        yield* forge.set({
          ...current,
          mrs: Arr.map(current.mrs, (one) =>
            one.iid === "715"
              ? { ...one, approved: true, approvers: ["alice"], reviews: APPROVED_REVIEW }
              : one,
          ),
        });

        const ended = yield* until(
          () => client.run({ runId }),
          (view) => view?.status.status === "complete" || view?.status.status === "failed",
          world.state,
        );
        expect(ended?.status).toMatchObject({ status: "complete" });
        expect((yield* forge.model()).merges ?? []).toHaveLength(1);
        expect((yield* sendsTo(core, terminal)).length).toBe(sentBefore);
      }).pipe(Effect.orDie),
    [],
  ));

test("a merge the stand-in refuses writes no merged Manager log entry", () =>
  proves(
    "collie-manager-merge-refused-",
    (world, core) =>
      Effect.gen(function* () {
        let provedHead = "";
        const { checkout, client, human, manager, project } = yield* mergeWorld(
          world,
          core,
          (cwd) =>
            Effect.gen(function* () {
              provedHead = yield* pushBranch(cwd, SHARED, "mk/716", "refuse.ts");
              return [readyMr("716", SHARED, "mk/716", provedHead)];
            }),
          { refusesMerge: true },
        );
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Refused merge", project },
            "t-refuse",
          ))?.task ?? "";
        const started = yield* actAs(
          manager,
          {
            kind: "start",
            workflow: "release",
            workspace: checkout,
            task,
            inputs: { mr: mrUrl("716"), ship: "merge" },
          },
          "m-merge-refuse",
        );
        const runId = started?.run ?? "";

        const ended = yield* until(
          () => client.run({ runId }),
          (view) => view?.status.status === "complete" || view?.status.status === "failed",
          world.state,
        );
        expect(ended?.status.status).toBe("failed");

        const log = (yield* human.manager({ project })).log;
        expect(Arr.filter(log?.entries ?? [], (one) => one.grant === "merge_shared")).toEqual([]);
      }).pipe(Effect.orDie),
    [],
  ));

test("retargeted to default branch, final MR, another Project's shared branch, another Run's agent, and Flock chat without human words all ask mk with no merge", () =>
  proves(
    "collie-manager-merge-guards-",
    (world, core) =>
      Effect.gen(function* () {
        let hRetarget = "";
        let hFinal = "";
        let hOther = "";
        let hAgent = "";
        let hChat = "";
        const { checkout, forge, client, human, manager } = yield* mergeWorld(world, core, (cwd) =>
          Effect.gen(function* () {
            hRetarget = yield* pushBranch(cwd, SHARED, "mk/720", "retarget.ts");
            hFinal = yield* pushBranch(cwd, "master", "mk/721", "final.ts");
            hOther = yield* pushBranch(cwd, "master", "mk/722", "other.ts");
            hAgent = yield* pushBranch(cwd, SHARED, "mk/723", "agent.ts");
            hChat = yield* pushBranch(cwd, SHARED, "mk/724", "chat.ts");
            return [
              readyMr("720", SHARED, "mk/720", hRetarget, {
                approved: false,
                approvers: [],
                reviews: [],
                required: 1,
              }),
              readyMr("721", "master", "mk/721", hFinal),
              readyMr("722", OTHER_SHARED, "mk/722", hOther),
              readyMr("723", SHARED, "mk/723", hAgent),
              readyMr("724", SHARED, "mk/724", hChat),
            ];
          }),
        );
        const otherProject = yield* created(human, "Search Team", "github.com/cego/shop");
        expect(
          (yield* acted(
            human,
            { kind: "project_shared_branch", project: otherProject, name: "Search" },
            "share-other",
          ))?.state,
        ).toBe("applied");

        const rRetarget =
          (yield* actAs(
            manager,
            {
              kind: "start",
              workflow: "release",
              workspace: checkout,
              inputs: { mr: mrUrl("720"), ship: "merge" },
            },
            "m-retarget",
          ))?.run ?? "";
        yield* until(
          () => cardOf(human, rRetarget),
          (seen) => seen?.approval !== undefined,
          world.state,
        );
        const cur = yield* forge.model();
        yield* forge.set({
          ...cur,
          mrs: Arr.map(cur.mrs, (one) =>
            one.iid === "720"
              ? {
                  ...one,
                  targetBranch: "master",
                  approved: true,
                  approvers: ["alice"],
                  reviews: APPROVED_REVIEW,
                }
              : one,
          ),
        });

        const rFinal =
          (yield* actAs(
            manager,
            {
              kind: "start",
              workflow: "release",
              workspace: checkout,
              inputs: { mr: mrUrl("721"), ship: "merge" },
            },
            "m-final",
          ))?.run ?? "";

        const rOther =
          (yield* actAs(
            manager,
            {
              kind: "start",
              workflow: "release",
              workspace: checkout,
              inputs: { mr: mrUrl("722"), ship: "merge" },
            },
            "m-other",
          ))?.run ?? "";

        yield* registerAgent(
          { session: null, workspaceId: null, cwd: checkout },
          {
            role: "implementer",
            agent: "builder",
            paneId: "p-1",
            workspaceId: null,
            runId: "run-other",
            workflow: "plain",
            at: "2026-12-16T00:00:00.000Z",
          },
        ).pipe(Effect.provide(recordsAt(world.state)));
        const agentDoor = yield* doorAs(world, {
          frontDoor: "agent",
          from: { run: "run-other", agent: "builder" },
        });
        const rAgent =
          (yield* actAs(
            agentDoor,
            {
              kind: "start",
              workflow: "release",
              workspace: checkout,
              inputs: { mr: mrUrl("723"), ship: "merge" },
            },
            "a-merge",
          ))?.run ?? "";

        const chatDoor = yield* doorAs(world, {
          frontDoor: "chat",
          conversation: "flock-1",
        });
        const rChat =
          (yield* actAs(
            chatDoor,
            {
              kind: "start",
              workflow: "release",
              workspace: checkout,
              inputs: { mr: mrUrl("724"), ship: "merge" },
            },
            "c-merge",
          ))?.run ?? "";

        for (const runId of [rRetarget, rFinal, rOther, rAgent, rChat]) {
          const view = yield* until(
            () => client.run({ runId }),
            (seen) => (seen?.waiting.length ?? 0) > 0,
            world.state,
          );
          expect((view?.waiting.length ?? 0) > 0).toBe(true);
        }
        expect((yield* forge.model()).merges ?? []).toEqual([]);
      }).pipe(Effect.orDie),
    [],
  ));

const MERGE_OFFERED = `import { Host, Run, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "merge-offered",
  input: Schema.Struct({ mr: Schema.String }),
  hints: { mr: "goal" },
  output: Schema.String,
  followUps: [
    {
      id: "release",
      title: "Release",
      workflow: "release",
      when: "succeeded",
      ships: "release",
      given: { ship: "release" },
      inputs: { mr: "merge-request" },
    },
    {
      id: "merge",
      title: "Merge",
      workflow: "release",
      when: "succeeded",
      ships: "merge",
      given: { ship: "merge" },
      inputs: { mr: "merge-request" },
    },
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      yield* (yield* Host).mergeRequest((yield* Run).id, input.mr);
      return input.mr;
    }),
});
`;

test("a Manager taking the Merge offer is admitted under start and lands a shared-branch merge, while the Release offer is still refused", () =>
  proves(
    "collie-manager-merge-offer-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${world.user}/merge-offered.workflow.ts`, MERGE_OFFERED);
        let provedHead = "";
        const { checkout, forge, client, human, manager, project } = yield* mergeWorld(
          world,
          core,
          (cwd) =>
            Effect.gen(function* () {
              provedHead = yield* pushBranch(cwd, SHARED, "mk/718", "offer.ts");
              return [readyMr("718", SHARED, "mk/718", provedHead)];
            }),
        );
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Merge via offer", project },
            "t-offer",
          ))?.task ?? "";
        const parent =
          (yield* actAs(
            human,
            {
              kind: "start",
              workflow: "merge-offered",
              workspace: checkout,
              task,
              inputs: { mr: mrUrl("718") },
            },
            "s-offer-parent",
          ))?.run ?? "";
        yield* until(
          () => client.run({ runId: parent }),
          (view) => view?.status.status === "complete",
          world.state,
        );

        const refusedRelease = yield* actAs(
          manager,
          { kind: "take_offer", run: parent, offer: "release" },
          "m-offer-release",
        );
        expect(refusedRelease?.state).toBe("skipped");
        expect(refusedRelease?.note).toContain("ships it (release)");

        const takenMerge = yield* actAs(
          manager,
          { kind: "take_offer", run: parent, offer: "merge" },
          "m-offer-merge",
        );
        expect(takenMerge?.state).toBe("applied");
        const runId = takenMerge?.run ?? "";
        expect(runId).not.toBe("");

        const done = yield* until(
          () => client.run({ runId }),
          (view) => view?.status.status === "complete",
          world.state,
        );
        expect(done?.status.status).toBe("complete");
        expect(done?.waiting).toEqual([]);
        expect((yield* forge.model()).merges ?? []).toHaveLength(1);

        const log = (yield* human.manager({ project })).log;
        const entries = Arr.filter(log?.entries ?? [], (one) => one.grant === "merge_shared");
        expect(entries).toHaveLength(1);
        expect(entries[0]?.run).toBe(runId);

        const snapshot = yield* snapshotOf(human);
        const card = Option.getOrUndefined(Arr.findFirst(snapshot.tasks, (one) => one.id === task));
        expect(card?.target?.merge?.by).toBe("manager");
        expect(card?.target?.merge?.entry).toBe(entries[0]?.id);
      }).pipe(Effect.orDie),
    [],
  ));

test("a later human Go after an earlier granted Go failed writes no Manager log entry or target.merge", () =>
  proves(
    "collie-manager-merge-stale-go-",
    (world, core) =>
      Effect.gen(function* () {
        let provedHead = "";
        const { checkout, forge, client, human, manager, project } = yield* mergeWorld(
          world,
          core,
          (cwd) =>
            Effect.gen(function* () {
              provedHead = yield* pushBranch(cwd, SHARED, "mk/717", "stale.ts");
              return [readyMr("717", SHARED, "mk/717", provedHead)];
            }),
          {
            mergeFailures: [
              { status: 503, message: "retry 1" },
              { status: 503, message: "retry 2" },
              { status: 503, message: "retry 3" },
            ],
          },
          { COLLIE_RELEASE_MERGE_SPACING: "1500 millis" },
        );
        const task =
          (yield* actAs(
            human,
            { kind: "create_task", instruction: "Retry after human Go", project },
            "t-stale",
          ))?.task ?? "";
        const runId =
          (yield* actAs(
            manager,
            {
              kind: "start",
              workflow: "release",
              workspace: checkout,
              task,
              inputs: { mr: mrUrl("717"), ship: "merge" },
            },
            "m-stale-1",
          ))?.run ?? "";

        yield* until(
          () => forge.model(),
          (seen) => (seen.mergeFailures?.length ?? 0) < 3,
          world.state,
        );

        const narrowed = yield* actAs(
          human,
          { kind: "manager_set", project, grants: { merge_shared: "ask" } },
          "h-narrow-stale",
        );
        expect(narrowed?.state).toBe("applied");

        const duringRetry = yield* forge.model();
        yield* forge.set({
          ...duringRetry,
          mrs: Arr.map(duringRetry.mrs, (one) =>
            one.iid === "717"
              ? { ...one, approved: false, approvers: [], reviews: [], required: 1 }
              : one,
          ),
        });

        yield* until(
          () => cardOf(human, runId),
          (seen) => seen?.approval !== undefined,
          world.state,
        );

        const waitingApproval = yield* forge.model();
        yield* forge.set({
          ...waitingApproval,
          mergeFailures: [],
          mrs: Arr.map(waitingApproval.mrs, (one) =>
            one.iid === "717"
              ? {
                  ...one,
                  approved: true,
                  approvers: ["alice"],
                  reviews: APPROVED_REVIEW,
                  required: 1,
                }
              : one,
          ),
        });

        const askedGo2 = yield* until(
          () => client.run({ runId }),
          (view) => Arr.some(view?.waiting ?? [], (one) => one.name === "go-2"),
          world.state,
        );
        expect(Arr.some(askedGo2?.waiting ?? [], (one) => one.name === "go-2")).toBe(true);

        yield* human.answer({
          runId,
          decision: "go-2",
          value: "Merge",
          request: "h-go2-stale",
        });

        const done = yield* until(
          () => client.run({ runId }),
          (view) => view?.status.status === "complete",
          world.state,
        );
        expect(done?.status.status).toBe("complete");
        expect((yield* forge.model()).merges ?? []).toHaveLength(1);

        const log = (yield* human.manager({ project })).log;
        expect(Arr.filter(log?.entries ?? [], (one) => one.grant === "merge_shared")).toEqual([]);

        const snapshot = yield* snapshotOf(human);
        const card = Option.getOrUndefined(Arr.findFirst(snapshot.tasks, (one) => one.id === task));
        expect(card?.target?.merge).toBeUndefined();
      }).pipe(Effect.orDie),
    [],
  ));
