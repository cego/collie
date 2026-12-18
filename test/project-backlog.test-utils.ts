import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test as bunTest,
} from "bun:test";
import { Config, Effect, FileSystem, Schema } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { http, passthrough } from "msw";
import { setupServer } from "msw/node";
import { readAudit } from "../src/audit";
import { BoardMessage, ProjectBacklog } from "../src/board-model";
import type { BoardSnapshot } from "../src/board-model";
import { writeConfigValue } from "../src/config";
import { readProject, writeProject } from "../src/project";
import { registerAgent } from "../src/registry";
import { FakeBin } from "./support/bin";
import { runEffect as runLive, memoryRecords } from "./support/effect";
import { forgeOnPath, serveForges } from "./support/forge";
import type { ForgeModel } from "./support/forge";
import { answerLinear, standIn } from "./support/linear-standin";
import { Rig } from "./support/recorder";
import { until, watching } from "./support/watching";
import { collie, collieAtTerminal, proves } from "./support/world";
import { fixtures } from "./support/host";
import { Registry } from "../src/engine";
import { twoMachines } from "./support/peers";
import { peersOf } from "../src/peers";
import { hostInstallation } from "../src/project";
import {
  intake,
  keyed as machinesKeyed,
  linkedPayments,
  receiptOf,
} from "./support/linear-machines";
import { shardedTest } from "./support/sharded";

export const SHARES = 3;

export const register = (share: number) => {
  const test = shardedTest(share, SHARES);

  const LINEAR = "https://linear.standin/graphql";
  let linear = standIn();
  const network = setupServer(
    http.post(LINEAR, ({ request }) => answerLinear(linear)(request)),
    http.all(/^http:\/\/(127\.0\.0\.1|localhost)[:/]/, () => passthrough()),
  );
  network.listen({ onUnhandledRequest: "error" });
  afterAll(() => network.close());

  let rig: Rig;
  beforeEach(() =>
    runLive(
      Effect.gen(function* () {
        rig = yield* Rig.make();
        linear = standIn();
        yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
        );
      }),
    ),
  );
  afterEach(() => runLive(rig.close()));

  const PAYMENTS_LINEAR = "https://linear.app/cego/project/payments-v2-3f2a1b9c8d7e";
  const forgeModel = (forge: "github" | "gitlab", project: string) => {
    const model: ForgeModel = {
      installed: true,
      loggedIn: [forge === "github" ? "github.com" : "gitlab.example.com"],
      login: "mk",
      mrs: [],
      issues: [
        { project, number: 1, title: "Refunds fail", body: "", state: "open" },
        { project, number: 2, title: "Old export", body: "", state: "closed" },
        { project, number: 3, title: "Slow export", body: "", state: "open" },
        {
          project: `${project}-other`,
          number: 4,
          title: "Elsewhere",
          body: "",
          state: "open",
        },
      ],
    };
    return model;
  };

  type Host = ReturnType<typeof watching>;
  type Door = Effect.Success<Host["door"]>;
  type Hosted =
    Parameters<Host["session"]>[1] extends Effect.Effect<unknown, unknown, infer R> ? R : never;
  type Faked = Effect.Success<ReturnType<Host["gitlab"]>>;
  const hosting = <A, E>(
    model: ForgeModel,
    forge: "github" | "gitlab",
    work: (host: Host, faked: Faked) => Effect.Effect<A, E, Hosted>,
  ) => {
    const host = watching(rig);
    return host.runEffect(
      Effect.gen(function* () {
        const faked = yield* host.gitlab(model, forge);
        const fs = yield* FileSystem.FileSystem;
        yield* writeConfigValue(rig.userDir, "projects.root", `${rig.root}/work`);
        yield* fs.writeFileString(`${host.dir()}/installation`, "test-install");
        return yield* host.session(faked, work(host, faked));
      }),
    );
  };
  const linearEnv = Effect.map(Config.String("HOME"), (home) => `${home}/.config/linear`);
  const keyed = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* linearEnv;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(
      `${dir}/env`,
      `LINEAR_API_KEY=${linear.key}\nLINEAR_API_URL=${LINEAR}\n`,
    );
  });
  const boardMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardMessage));
  // WARNING: the in-process door hands on each publication as encoded once, whatever its type says.
  const unwired = (sent: BoardMessage | { readonly wire: string }) =>
    "wire" in sent ? boardMessage(sent.wire).pipe(Effect.orDie) : Effect.succeed(sent);
  const snapshotOf = (door: Door) =>
    door.boardFresh().pipe(
      Effect.orDie,
      Effect.flatMap(unwired),
      Effect.filterOrElse(
        (first): first is BoardSnapshot => first._tag === "Snapshot",
        () => Effect.die(new Error("the host sent no board")),
      ),
    );
  const acted = (door: Door, action: Schema.Json, request: string) =>
    door.act({ actions: [action], request }).pipe(
      Effect.map(([one]) => one),
      Effect.orDie,
    );
  const declared = (host: Host, declaration: Parameters<Door["declare"]>[0]) =>
    Effect.tap(host.door, (door) => door.declare(declaration).pipe(Effect.orDie));
  let creates = 0;
  const byRef = <A extends readonly [string, ...ReadonlyArray<unknown>]>(rows: ReadonlyArray<A>) =>
    Arr.sort(
      rows,
      Order.mapInput(Order.String, (row: A) => row[0]),
    );
  const created = (door: Door, action: Schema.Json) =>
    Effect.map(acted(door, action, `create-${(creates += 1)}`), (made) => {
      expect(made).toMatchObject({ state: "applied" });
      return made?.project ?? "";
    });
  const backlogOf = (door: Door, project: string, after?: string) =>
    door.projectBacklog(after === undefined ? { project } : { project, after }).pipe(Effect.orDie);
  const rowOf = (read: Effect.Success<ReturnType<typeof backlogOf>>, ref: string) =>
    Option.getOrUndefined(Arr.findFirst(read.items, (one) => one.ref === ref));

  test("a Project linked to a Linear project answers its open issues, the one taken in carrying its Task, and pages through the rest", () =>
    hosting(forgeModel("github", "github.com/cego/payments"), "github", (host) =>
      Effect.gen(function* () {
        yield* keyed;
        const door = yield* host.door;
        expect(yield* door.capabilities()).toMatchObject({
          projectBacklog: true,
        });
        const payments = yield* created(door, {
          kind: "project_create",
          name: "Payments",
          linear: PAYMENTS_LINEAR,
          repository: "github.com/cego/payments",
        });
        const taken = yield* acted(
          door,
          { kind: "linear_intake", issue: "PAY-1", project: payments },
          "intake-1",
        );
        expect(taken?.state).toBe("applied");

        const first = yield* backlogOf(door, payments);
        expect(first.source).toMatchObject({
          kind: "linear",
          name: "Payments v2",
        });
        expect(first.unreadable).toBeUndefined();
        expect(rowOf(first, "PAY-1")).toMatchObject({
          title: "Payments work 1",
          state: "Todo",
          url: "https://linear.app/cego/issue/PAY-1",
          task: {
            installation: "test-install",
            id: taken?.task,
            name: "PAY-1 Payments work 1",
          },
        });
        expect(rowOf(first, "PAY-2")?.task).toBeUndefined();
        expect(rowOf(first, "PAY-51")).toBeUndefined();
        expect(first.next).toEqual(expect.any(String));

        const second = yield* backlogOf(door, payments, first.next ?? "");
        expect(rowOf(second, "PAY-51")).toMatchObject({
          title: "Payments work 51",
        });
        expect(rowOf(second, "PAY-1")).toBeUndefined();
      }),
    ));

  for (const [forge, project, list] of [
    ["github", "github.com/cego/payments", "https://github.com/cego/payments/issues"],
    [
      "gitlab",
      "gitlab.example.com/cego/payments",
      "https://gitlab.example.com/cego/payments/-/issues",
    ],
  ] as const) {
    test(`a Project naming a ${forge} repository and no Linear project answers its open issues`, () =>
      hosting(forgeModel(forge, project), forge, (host) =>
        Effect.gen(function* () {
          const door = yield* host.door;
          const payments = yield* created(door, {
            kind: "project_create",
            name: "Payments",
            repository: project,
          });
          const read = yield* backlogOf(door, payments);
          expect(read).toMatchObject({
            source: { kind: "issues", repository: project, forge, url: list },
            next: null,
          });
          expect(
            byRef(Arr.map(read.items, (one) => [one.ref, one.title, one.state, one.url] as const)),
          ).toEqual([
            ["#1", "Refunds fail", "Open", `${list}/1`],
            ["#3", "Slow export", "Open", `${list}/3`],
          ]);
        }),
      ));
  }

  test("a GitLab Project without an explicit forge field still infers gitlab for its issues backlog", () =>
    hosting(forgeModel("gitlab", "gitlab.example.com/cego/payments"), "gitlab", (host) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        const payments = yield* created(door, {
          kind: "project_create",
          name: "Payments",
          repository: "gitlab.example.com/cego/payments",
        });
        const record = yield* readProject(payments);
        expect(record).not.toBeNull();
        if (record !== null) {
          const { forge: _dropped, ...withoutForge } = record;
          yield* writeProject(withoutForge);
        }
        const read = yield* backlogOf(door, payments);
        expect(read.source).toEqual({
          kind: "issues",
          repository: "gitlab.example.com/cego/payments",
          forge: "gitlab",
          url: "https://gitlab.example.com/cego/payments/-/issues",
        });
      }),
    ));

  test("an issue taken in by #n is one Task of the Project shown on its row, the same again opens it, and distinct makes a second", () =>
    hosting(forgeModel("github", "github.com/cego/payments"), "github", (host) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        const payments = yield* created(door, {
          kind: "project_create",
          name: "Payments",
          repository: "github.com/cego/payments",
        });
        const intake = (request: string, distinct?: boolean) =>
          acted(
            door,
            distinct === true
              ? { kind: "issue_intake", issue: "#1", project: payments, distinct }
              : { kind: "issue_intake", issue: "#1", project: payments },
            request,
          );
        const first = yield* intake("intake-1");
        expect(first?.state).toBe("applied");
        const task = first?.task ?? "";
        expect(task).not.toBe("");
        expect(rowOf(yield* backlogOf(door, payments), "#1")?.task).toEqual({
          installation: "test-install",
          id: task,
          name: "#1 Refunds fail",
        });
        expect(rowOf(yield* backlogOf(door, payments), "#3")?.task).toBeUndefined();

        const again = yield* intake("intake-2");
        expect(again).toMatchObject({ state: "applied", task });
        expect(again?.note).toContain("already");
        const separate = yield* intake("intake-3", true);
        expect(separate?.state).toBe("applied");
        expect(separate?.task).not.toBe(task);
        expect(rowOf(yield* backlogOf(door, payments), "#1")?.task?.id).toBe(task);

        const board = yield* snapshotOf(door);
        expect(
          Arr.map(
            Arr.filter(board.tasks, (one) => one.projectId?.id === payments),
            (one) => one.id,
          ).sort(),
        ).toEqual([task, separate?.task ?? ""].sort());
      }),
    ));

  test("a Project with no source answers null with the fix, one with no Linear key answers the sign-in fix, and a refusing forge answers its reason", () =>
    hosting(
      {
        ...forgeModel("github", "github.com/cego/payments"),
        httpFault: {
          status: 403,
          message: "Resource not accessible by integration",
        },
      },
      "github",
      (host) =>
        Effect.gen(function* () {
          yield* keyed;
          const door = yield* host.door;
          const bare = yield* created(door, {
            kind: "project_create",
            name: "Bare",
          });
          const none = yield* backlogOf(door, bare);
          expect(none).toMatchObject({ source: null, items: [], next: null });
          expect(none.unreadable?.fix).toContain("link a Linear project");
          expect(none.unreadable?.fix).toContain("repository");

          const linked = yield* created(door, {
            kind: "project_create",
            name: "Linked",
            linear: PAYMENTS_LINEAR,
          });
          yield* (yield* FileSystem.FileSystem).remove(`${yield* linearEnv}/env`);
          const unsigned = yield* backlogOf(door, linked);
          expect(unsigned).toMatchObject({
            source: { kind: "linear" },
            items: [],
          });
          expect(unsigned.unreadable?.fix).toContain("LINEAR_API_KEY");

          const refused = yield* backlogOf(
            door,
            yield* created(door, {
              kind: "project_create",
              name: "Payments",
              repository: "github.com/cego/payments",
            }),
          );
          expect(refused).toMatchObject({
            source: { kind: "issues" },
            items: [],
          });
          expect(refused.unreadable?.reason).toContain("Resource not accessible by integration");
        }),
    ));

  test("an agent reads the same backlog through collie_backlog and its issue_intake is recorded as itself", () =>
    hosting(forgeModel("github", "github.com/cego/payments"), "github", (host) =>
      Effect.gen(function* () {
        yield* registerAgent(
          { session: null, workspaceId: null, cwd: rig.projectDir },
          {
            role: "implementer",
            agent: "build-1",
            paneId: "p-1",
            workspaceId: null,
            runId: "run-1",
            workflow: "implement",
            at: "2026-11-04T09:00:00.000Z",
          },
        );
        const door = yield* host.door;
        const agent = yield* declared(host, {
          frontDoor: "agent",
          from: { agent: "build-1" },
        });
        const payments = yield* created(door, {
          kind: "project_create",
          name: "Payments",
          repository: "github.com/cego/payments",
        });
        const refusedIntake = yield* acted(
          agent,
          {
            kind: "issue_intake",
            issue: "github.com/cego/payments#3",
            project: payments,
          },
          "agent-intake-refused",
        );
        expect(refusedIntake?.state).toBe("skipped");
        const installation = (yield* hostInstallation(host.dir())) ?? "";
        const manager = yield* declared(host, {
          frontDoor: "agent",
          project: { installation, id: payments },
        });
        const taken = yield* acted(
          manager,
          {
            kind: "issue_intake",
            issue: "github.com/cego/payments#3",
            project: payments,
          },
          "agent-intake",
        );
        expect(taken?.state).toBe("applied");
        const said = yield* agent.read({
          tool: "collie_backlog",
          input: { project: payments },
        });
        expect(said).toContain("#1 Refunds fail");
        expect(said).toContain("https://github.com/cego/payments/issues/1");
        expect(said).toContain(`#3 Slow export`);
        expect(said).toContain(taken?.task ?? "no task");
        const audit = yield* readAudit(host.dir()).pipe(Effect.provide(memoryRecords));
        expect(
          Arr.map(
            Arr.filter(audit, (line) => line.operation === "issue_intake"),
            (line) => line.actor.origin,
          ),
        ).toEqual(["agent"]);
      }),
    ));

  test("the CLI reads a Project's backlog as the host answers it and takes an issue in", () =>
    proves(
      "collie-backlog-cli-",
      (world) =>
        Effect.gen(function* () {
          const bin = yield* Effect.acquireRelease(FakeBin.make(`${world.home}/bin`), (made) =>
            made.restore(),
          );
          const forge = yield* forgeOnPath(
            bin,
            "github",
            forgeModel("github", "github.com/cego/payments"),
          );
          const api = yield* serveForges(forge);
          yield* bin.restore();
          const env = {
            PATH: `${bin.dir}:${Bun.env.PATH}`,
            COLLIE_FORGE_API: api,
          };
          const made = yield* collie(
            world,
            ["project", "create", "--name", "Payments", "--repository", "github.com/cego/payments"],
            env,
          );
          const { project: payments } = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ project: Schema.String }),
          )(made.envelope.data);
          const taken = yield* collie(
            world,
            ["task", "intake-issue", "--issue", "#1", "--project", payments],
            env,
          );
          const { task } = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ installation: Schema.String, task: Schema.String }),
          )(taken.envelope.data);
          const read = yield* collie(world, ["project", "backlog", "--project", payments], env);
          expect(read.envelope).toMatchObject({
            ok: true,
            data: {
              source: {
                kind: "issues",
                repository: "github.com/cego/payments",
                forge: "github",
              },
              next: null,
            },
          });
          const { items } = yield* Schema.decodeUnknownEffect(ProjectBacklog)(read.envelope.data);
          expect(byRef(Arr.map(items, (one) => [one.ref, one.task?.id ?? null] as const))).toEqual([
            ["#1", task],
            ["#3", null],
          ]);
        }),
      [],
    ));

  const MERGED = "5e1f00d";
  const PAYMENTS_REPO = "github.com/cego/payments";
  const PULL = "https://github.com/cego/payments/pull/7";
  const mergedPull = (over: Partial<ForgeModel> = {}) => {
    const model: ForgeModel = {
      ...forgeModel("github", PAYMENTS_REPO),
      mrs: [{ project: PAYMENTS_REPO, iid: "7", state: "merged", mergedSha: MERGED }],
      ...over,
    };
    return model;
  };
  const production = (deployed: string) => [{ name: "production", tier: "production", deployed }];
  const worked = (host: Host, task: string, workflow: string, mr: string) =>
    Effect.gen(function* () {
      const registry = yield* Registry;
      const { runId } = yield* registry.start({
        generation: yield* registry.load(`${fixtures}/${workflow}.workflow.ts`),
        request: `${workflow}-${task}-${mr}`,
        project: rig.projectDir,
        input: { mr },
        text: {},
        task,
      });
      yield* until(
        () => host.status(runId),
        (view) => view?.mr === mr && (workflow !== "owns-mr" || view.status.status === "complete"),
      );
      return runId;
    });
  const linkedIssue = (door: Door, issue = "PAY-1", repository: string = PAYMENTS_REPO) =>
    Effect.gen(function* () {
      yield* keyed;
      const payments = yield* created(door, {
        kind: "project_create",
        name: "Payments",
        linear: PAYMENTS_LINEAR,
        repository,
      });
      const taken = yield* acted(
        door,
        { kind: "linear_intake", issue, project: payments },
        `in-${issue}`,
      );
      return { payments, task: taken?.task ?? "" };
    });

  test("a merged merge request waits while production does not carry it, and is finished once a production deployment does", () =>
    hosting(mergedPull({ environments: production("0ld0ld0") }), "github", (host, faked) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        const { payments, task } = yield* linkedIssue(door);
        yield* worked(host, task, "owns-mr", PULL);

        expect(rowOf(yield* backlogOf(door, payments), "PAY-1")?.finished).toEqual({
          mrs: [{ id: "github.com/cego/payments#7", url: PULL, state: "merged" }],
          going: false,
          verdict: "waits",
          why: "Merged, waits for production",
        });
        expect(rowOf(yield* backlogOf(door, payments), "PAY-2")?.finished).toBeUndefined();

        yield* faked.set(mergedPull({ environments: production(MERGED) }));
        expect(rowOf(yield* backlogOf(door, payments), "PAY-1")?.finished).toEqual({
          mrs: [{ id: "github.com/cego/payments#7", url: PULL, state: "in-prod" }],
          going: false,
          verdict: "finished",
          why: "In production",
        });
      }),
    ));

  const LAB_REPO = "gitlab.example.com/cego/payments";
  const LAB_MR = "https://gitlab.example.com/cego/payments/-/merge_requests/7";
  const released = (tag: string) => ({
    releases: [{ tag, sha: "be11e5d" }],
    ancestry: { be11e5d: [MERGED] },
  });

  for (const [forge, repository, url, id] of [
    ["github", PAYMENTS_REPO, PULL, "github.com/cego/payments#7"],
    ["gitlab", LAB_REPO, LAB_MR, "gitlab.example.com/cego/payments!7"],
  ] as const) {
    test(`a ${forge} repository with no production environment is finished by a release tag that contains the merge, and is unjudged without one while a yes is refused`, () => {
      const model = (over: Partial<ForgeModel>) => {
        const returned: ForgeModel = {
          ...forgeModel(forge, repository),
          mrs: [{ project: repository, iid: "7", state: "merged", mergedSha: MERGED }],
          ...over,
        };
        return returned;
      };
      return hosting(model(released("v1.4.0")), forge, (host, faked) =>
        Effect.gen(function* () {
          const door = yield* host.door;
          const { payments, task } = yield* linkedIssue(door, "PAY-1", repository);
          yield* worked(host, task, "owns-mr", url);

          expect(rowOf(yield* backlogOf(door, payments), "PAY-1")?.finished).toEqual({
            mrs: [{ id, url, state: "tagged", tag: "v1.4.0" }],
            going: false,
            verdict: "finished",
            why: "Released in v1.4.0",
          });

          const suggestion = (yield* backlogOf(door, payments)).suggestion;
          yield* faked.set(model({ releases: [{ tag: "v1.3.0", sha: "01dbe11" }] }));
          const refused = yield* (yield* operatorOf(host))
            .confirm({
              proposal: suggestion?.id ?? "",
              hash: suggestion?.hash ?? "",
              request: "yes-1",
            })
            .pipe(Effect.flip);
          expect(refused).toMatchObject({
            refused: "not_current",
            detail: expect.stringContaining(
              "PAY-1 is no longer finished: No production environment and no release tag",
            ),
          });
          expect(rowOf(yield* backlogOf(door, payments), "PAY-1")?.finished).toEqual({
            mrs: [{ id, url, state: "merged" }],
            going: false,
            verdict: "unjudged",
            why: "No production environment and no release tag",
          });
        }),
      );
    });
  }

  test("confirm refuses linear_complete when the forge becomes unreadable before confirmation", () =>
    hosting(mergedPull(released("v1.4.0")), "github", (host, faked) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        const { payments, task } = yield* linkedIssue(door);
        yield* worked(host, task, "owns-mr", PULL);
        const suggestion = (yield* backlogOf(door, payments)).suggestion;
        expect(suggestion?.issues).toEqual(["PAY-1"]);

        yield* faked.set({ installed: true, loggedIn: [], login: "mk", mrs: [] });
        const refused = yield* (yield* operatorOf(host))
          .confirm({
            proposal: suggestion?.id ?? "",
            hash: suggestion?.hash ?? "",
            request: "yes-unread",
          })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({
          refused: "not_current",
          detail: expect.stringContaining("PAY-1 is no longer finished"),
        });
      }),
    ));

  test("a listed production environment that does not carry the merge waits, even when a release tag contains it", () =>
    hosting(
      mergedPull({ environments: production("0ld0ld0"), ...released("v1.4.0") }),
      "github",
      (host) =>
        Effect.gen(function* () {
          const door = yield* host.door;
          const { payments, task } = yield* linkedIssue(door);
          yield* worked(host, task, "owns-mr", PULL);
          expect(rowOf(yield* backlogOf(door, payments), "PAY-1")?.finished).toMatchObject({
            mrs: [{ state: "merged" }],
            verdict: "waits",
            why: "Merged, waits for production",
          });
        }),
    ));

  const PULL_8 = "https://github.com/cego/payments/pull/8";
  const MERGED_8 = "8e2f00d";

  test("a Task with two merge requests waits until both are in production, and an otherwise finished one waits while a Run of it is going", () =>
    hosting(
      mergedPull({
        mrs: [
          { project: PAYMENTS_REPO, iid: "7", state: "merged", mergedSha: MERGED },
          { project: PAYMENTS_REPO, iid: "8", state: "merged", mergedSha: MERGED_8 },
        ],
        environments: production(MERGED),
      }),
      "github",
      (host, faked) =>
        Effect.gen(function* () {
          const door = yield* host.door;
          const { payments, task } = yield* linkedIssue(door);
          yield* worked(host, task, "owns-mr", PULL);
          yield* worked(host, task, "owns-mr", PULL_8);
          const finished = () =>
            Effect.map(backlogOf(door, payments), (read) => rowOf(read, "PAY-1")?.finished);

          expect(yield* finished()).toMatchObject({
            going: false,
            verdict: "waits",
            why: "Merged, waits for production",
          });
          expect(
            byRef(Arr.map((yield* finished())?.mrs ?? [], (one) => [one.url, one.state] as const)),
          ).toEqual([
            [PULL, "in-prod"],
            [PULL_8, "merged"],
          ]);

          yield* faked.set(
            mergedPull({
              mrs: [
                { project: PAYMENTS_REPO, iid: "7", state: "merged", mergedSha: MERGED },
                { project: PAYMENTS_REPO, iid: "8", state: "merged", mergedSha: MERGED_8 },
              ],
              environments: production(MERGED_8),
              ancestry: { [MERGED_8]: [MERGED] },
            }),
          );
          expect(yield* finished()).toMatchObject({
            going: false,
            verdict: "finished",
            why: "In production",
          });

          yield* worked(host, task, "asks-on-mr", PULL);
          expect(yield* finished()).toMatchObject({
            going: true,
            verdict: "waits",
            why: "A Run is still going",
          });
        }),
    ));

  test("a forge that refuses the production read leaves the issue unjudged with the forge's reason", () =>
    hosting(mergedPull({ deploysDown: true }), "github", (host) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        const { payments, task } = yield* linkedIssue(door);
        yield* worked(host, task, "owns-mr", PULL);
        expect(rowOf(yield* backlogOf(door, payments), "PAY-1")?.finished).toEqual({
          mrs: [{ id: "github.com/cego/payments#7", url: PULL, state: "merged" }],
          going: false,
          verdict: "unjudged",
          why: "GitHub could not be read: GitHub answered 404: 404",
        });
      }),
    ));

  test("an agent's collie_backlog gives the same evidence the host's backlog answers", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host) =>
      Effect.gen(function* () {
        yield* registerAgent(
          { session: null, workspaceId: null, cwd: rig.projectDir },
          {
            role: "implementer",
            agent: "build-1",
            paneId: "p-1",
            workspaceId: null,
            runId: "run-1",
            workflow: "implement",
            at: "2026-11-04T09:00:00.000Z",
          },
        );
        const door = yield* host.door;
        const agent = yield* declared(host, {
          frontDoor: "agent",
          from: { agent: "build-1" },
        });
        const { payments, task } = yield* linkedIssue(door);
        yield* worked(host, task, "owns-mr", PULL);
        expect(rowOf(yield* backlogOf(door, payments), "PAY-1")?.finished).toMatchObject({
          verdict: "finished",
          why: "In production",
        });
        const said = yield* agent.read({ tool: "collie_backlog", input: { project: payments } });
        expect(said).toContain(`finished: In production (${PULL} in production)`);
      }),
    ));

  test("the CLI prints each judged row's why and its --json carries the evidence", () => {
    const served = standIn();
    return proves(
      "collie-backlog-why-",
      (world) =>
        Effect.gen(function* () {
          const server = yield* Effect.acquireRelease(
            Effect.sync(() => Bun.serve({ port: 0, fetch: answerLinear(served) })),
            (one) => Effect.promise(() => one.stop(true)),
          );
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(`${world.home}/.config/linear`, { recursive: true });
          yield* fs.writeFileString(
            `${world.home}/.config/linear/env`,
            `LINEAR_API_KEY=${served.key}\nLINEAR_API_URL=http://127.0.0.1:${server.port}/graphql\n`,
          );
          const made = yield* collie(world, [
            "project",
            "create",
            "--name",
            "Payments",
            "--linear",
            PAYMENTS_LINEAR,
          ]);
          const { project: payments } = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ project: Schema.String }),
          )(made.envelope.data);
          expect(
            (yield* collie(world, ["task", "intake", "--issue", "PAY-1", "--project", payments]))
              .envelope.ok,
          ).toBe(true);

          const read = yield* collie(world, ["project", "backlog", "--project", payments]);
          const { items } = yield* Schema.decodeUnknownEffect(ProjectBacklog)(read.envelope.data);
          expect(rowOf({ items, source: null, next: null }, "PAY-1")?.finished).toEqual({
            mrs: [],
            going: false,
            verdict: "waits",
            why: "No merge request yet",
          });
          const human = yield* collieAtTerminal(world, [
            "project",
            "backlog",
            "--project",
            payments,
          ]);
          expect(human.output).toContain("waits: No merge request yet");
        }),
      [],
    );
  });

  test("an issue whose Task the other Machine holds is unjudged and names that Machine", () => {
    const served = standIn();
    return runLive(
      twoMachines(
        "collie-backlog-two-",
        (first, second) =>
          Effect.gen(function* () {
            const server = yield* Effect.acquireRelease(
              Effect.sync(() => Bun.serve({ port: 0, fetch: answerLinear(served) })),
              (one) => Effect.promise(() => one.stop(true)),
            );
            yield* machinesKeyed(first, served, server.port ?? 0);
            yield* machinesKeyed(second, served, server.port ?? 0);
            yield* first.lists([second]);
            expect((yield* first.cli(["--machine", "second", "board"])).envelope.ok).toBe(true);
            const there = yield* linkedPayments(second);
            const here = yield* linkedPayments(first);
            const owner = yield* receiptOf(yield* intake(first, "PAY-1", here));
            const firstInstallation = yield* hostInstallation(first.world.state);
            expect(owner.installation).toBe(firstInstallation ?? "");
            const named = Arr.findFirst(
              yield* peersOf(second.world.state),
              (peer) => peer.installation === owner.installation,
            );
            const holderName = Option.getOrUndefined(Option.map(named, (peer) => peer.name));
            expect(holderName).toBeDefined();
            expect(holderName).not.toBe(owner.installation);
            const read = yield* second.cli(["project", "backlog", "--project", there]);
            const { items } = yield* Schema.decodeUnknownEffect(ProjectBacklog)(read.envelope.data);
            expect(rowOf({ items, source: null, next: null }, "PAY-1")?.finished).toEqual({
              mrs: [],
              going: false,
              verdict: "unjudged",
              why: `Its Task is on ${holderName}`,
            });
          }),
        [],
      ),
    );
  });

  const withReleased = (one: typeof linear) =>
    one.states.push({
      id: "state-released",
      name: "Released",
      type: "completed",
      position: 2,
      team: "team-pay",
    });
  const moves = () => Arr.filter(linear.seen, (one) => one.operation === "MoveIssue");

  test("a backlog read with a finished issue suggests moving it to its team's completed state of lowest position, and writes nothing to Linear", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        const { payments, task } = yield* linkedIssue(door);
        withReleased(linear);
        yield* worked(host, task, "owns-mr", PULL);

        const read = yield* backlogOf(door, payments);
        expect(read.suggestion).toEqual({
          id: expect.any(String),
          hash: expect.any(String),
          state: "Released",
          issues: ["PAY-1"],
          states: ["Released"],
        });
        expect(moves()).toEqual([]);
      }),
    ));

  const bothMerged = () =>
    mergedPull({
      mrs: [
        { project: PAYMENTS_REPO, iid: "7", state: "merged", mergedSha: MERGED },
        { project: PAYMENTS_REPO, iid: "8", state: "merged", mergedSha: MERGED_8 },
      ],
      environments: production(MERGED_8),
      ancestry: { [MERGED_8]: [MERGED] },
    });
  const issueId = (n: number) => `issue-3f2a1b9c8d7e-${n}`;
  const linearState = (n: number) =>
    Option.getOrUndefined(Arr.findFirst(linear.issues, (one) => one.id === issueId(n)))?.state;
  const setLinearState = (n: number, state: { id: string; name: string; type: string }) => {
    const at = Option.getOrThrow(Arr.findFirstIndex(linear.issues, (one) => one.id === issueId(n)));
    linear.issues[at] = { ...linear.issues[at]!, state };
  };
  const finishedIssues = (host: Host, two: boolean) =>
    Effect.gen(function* () {
      const door = yield* host.door;
      const { payments, task } = yield* linkedIssue(door);
      withReleased(linear);
      yield* worked(host, task, "owns-mr", PULL);
      let second: { task?: string } | undefined;
      if (two) {
        second = yield* acted(
          door,
          { kind: "linear_intake", issue: "PAY-2", project: payments },
          "in-PAY-2",
        );
        yield* worked(host, second?.task ?? "", "owns-mr", PULL_8);
      }
      const suggestion = (yield* backlogOf(door, payments)).suggestion;
      expect(suggestion?.issues).toEqual(two ? ["PAY-1", "PAY-2"] : ["PAY-1"]);
      return {
        door,
        payments,
        second: second?.task ?? "",
        proposal: suggestion?.id ?? "",
        hash: suggestion?.hash ?? "",
      };
    });

  test("the operator's yes moves each suggested issue to that state, even after the 30 minutes other proposals last", () =>
    hosting(bothMerged(), "github", (host) =>
      Effect.gen(function* () {
        const { proposal, hash } = yield* finishedIssues(host, true);
        const operator = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
        yield* TestClock.adjust("31 minutes");
        const carried = yield* operator.confirm({ proposal, hash, request: "move-1" });
        expect(carried.results).toMatchObject([
          { kind: "linear_complete", state: "applied" },
          { kind: "linear_complete", state: "applied" },
        ]);
        expect(Arr.map(moves(), (one) => [one.variables.id, one.variables.stateId])).toEqual([
          [issueId(1), "state-released"],
          [issueId(2), "state-released"],
        ]);
        expect(linearState(1)?.name).toBe("Released");
        expect(linearState(2)?.name).toBe("Released");
      }),
    ));

  test("an agent's yes is refused as waiting for the human and moves nothing, and chat carrying the human's words moves it", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host) =>
      Effect.gen(function* () {
        yield* registerAgent(
          { session: null, workspaceId: null, cwd: rig.projectDir },
          {
            role: "implementer",
            agent: "build-1",
            paneId: "p-1",
            workspaceId: null,
            runId: "run-1",
            workflow: "implement",
            at: "2026-11-04T09:00:00.000Z",
          },
        );
        const { proposal, hash } = yield* finishedIssues(host, false);
        const agent = yield* declared(host, { frontDoor: "agent", from: { agent: "build-1" } });
        const refused = yield* agent
          .confirm({ proposal, hash, request: "agent-yes" })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({
          _tag: "ProposalRefused",
          refused: "operator_only",
          detail: expect.stringContaining("waits for the operator's yes"),
        });
        const own = yield* agent.propose({
          herd: null,
          interpretation: "move it myself",
          actions: [
            {
              kind: "linear_complete",
              project: "p-none",
              issue: issueId(1),
              identifier: "PAY-1",
              state: { id: "state-released", name: "Released" },
              from: { id: "state-unstarted", name: "Todo" },
            },
            { kind: "cleanup" },
          ],
          request: "agent-own",
        });
        expect(own).toMatchObject({
          ok: false,
          code: "invalid_input",
          human: expect.stringContaining("Only the host suggests"),
        });
        expect(moves()).toEqual([]);

        const chat = yield* declared(host, {
          frontDoor: "chat",
          conversation: "flock@mk-pc",
          said: "move them to Done",
        });
        const carried = yield* chat.confirm({ proposal, hash, request: "chat-yes" });
        expect(carried.results).toMatchObject([{ kind: "linear_complete", state: "applied" }]);
        expect(Arr.map(moves(), (one) => one.variables.stateId)).toEqual(["state-released"]);
      }),
    ));

  test("an issue Linear completed, or that was moved, since the suggestion is skipped naming its state and not written", () =>
    hosting(bothMerged(), "github", (host) =>
      Effect.gen(function* () {
        const { proposal, hash } = yield* finishedIssues(host, true);
        setLinearState(1, { id: "state-completed", name: "Done", type: "completed" });
        setLinearState(2, { id: "state-started", name: "In Progress", type: "started" });
        const operator = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
        const carried = yield* operator.confirm({ proposal, hash, request: "move-1" });
        expect(carried.results).toMatchObject([
          { state: "skipped", note: expect.stringContaining("Done") },
          { state: "skipped", note: expect.stringContaining("In Progress") },
        ]);
        expect(moves()).toEqual([]);
      }),
    ));

  test("a Linear key without write access fails the move with Linear's message and the fix", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host) =>
      Effect.gen(function* () {
        const { door, payments, proposal, hash } = yield* finishedIssues(host, false);
        linear.faults.push("scope");
        const operator = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
        const carried = yield* operator.confirm({ proposal, hash, request: "move-1" });
        const [step] = carried.results;
        expect(step?.state).toBe("failed");
        expect(step?.note).toStartWith("PAY-1: ");
        expect(step?.note).toContain("Invalid scope: `write` required");
        expect(step?.note).toContain("give this Machine's Linear key write access");
        expect(linearState(1)?.name).toBe("Todo");

        const again = (yield* backlogOf(door, payments)).suggestion;
        expect(again).toMatchObject({ issues: ["PAY-1"], state: "Released" });
        expect(again?.id).not.toBe(proposal);
        const moved = yield* operator.confirm({
          proposal: again?.id ?? "",
          hash: again?.hash ?? "",
          request: "move-2",
        });
        expect(moved.results).toMatchObject([{ kind: "linear_complete", state: "applied" }]);
        expect(linearState(1)?.name).toBe("Released");
      }),
    ));

  test("a forge read that fails keeps the pending suggestion, refuses confirm while unreadable, and confirms once readable again", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host, faked) =>
      Effect.gen(function* () {
        const { door, payments, proposal, hash } = yield* finishedIssues(host, false);
        yield* faked.set(mergedPull({ deploysDown: true }));
        expect(rowOf(yield* backlogOf(door, payments), "PAY-1")?.finished?.verdict).toBe(
          "unjudged",
        );
        expect((yield* backlogOf(door, payments)).suggestion).toMatchObject({ id: proposal, hash });
        const operator = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
        const refused = yield* operator
          .confirm({ proposal, hash, request: "move-while-down" })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({
          refused: "not_current",
          detail: expect.stringContaining("PAY-1 is no longer finished"),
        });
        expect(linearState(1)?.name).toBe("Todo");

        yield* faked.set(mergedPull({ environments: production(MERGED) }));
        const carried = yield* operator.confirm({ proposal, hash, request: "move-1" });
        expect(carried.results).toMatchObject([{ kind: "linear_complete", state: "applied" }]);
      }),
    ));

  const decodeProposed = Schema.decodeUnknownEffect(
    Schema.Struct({ proposal: Schema.Struct({ id: Schema.String, hash: Schema.String }) }),
  );

  test("another proposal is answered while a suggestion's Linear read is still out", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        const { payments, task } = yield* linkedIssue(door);
        withReleased(linear);
        yield* worked(host, task, "owns-mr", PULL);
        const chat = yield* declared(host, { frontDoor: "chat" });
        const proposed = yield* chat.propose({
          herd: null,
          interpretation: "a rule for Payments",
          actions: [{ kind: "guidance", project: payments, text: "Keep refunds small" }],
          request: "g-1",
        });
        const { proposal: guidance } = yield* decodeProposed(proposed.data);
        const operator = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
        const declining = operator.decline({
          proposal: guidance.id,
          hash: guidance.hash,
          request: "no-1",
        });
        const answered: Array<string> = [];
        const context = yield* Effect.context<never>();
        linear.beforeStates = () =>
          Effect.runPromiseWith(context)(declining).then(() => {
            answered.push("declined");
          });
        expect((yield* backlogOf(door, payments)).suggestion?.issues).toEqual(["PAY-1"]);
        expect(answered).toEqual(["declined"]);
      }),
    ));

  const PULL_9 = "https://github.com/cego/payments/pull/9";
  const MERGED_9 = "9e3f00d";
  const threeMerged = (deployed: string, ancestry: Record<string, ReadonlyArray<string>>) =>
    mergedPull({
      mrs: [
        { project: PAYMENTS_REPO, iid: "7", state: "merged", mergedSha: MERGED },
        { project: PAYMENTS_REPO, iid: "8", state: "merged", mergedSha: MERGED_8 },
        { project: PAYMENTS_REPO, iid: "9", state: "merged", mergedSha: MERGED_9 },
      ],
      environments: production(deployed),
      ancestry,
    });

  test("a grown finished set replaces the suggestion, Not now holds until another issue is finished, and then it is suggested again", () =>
    hosting(threeMerged(MERGED, {}), "github", (host, faked) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        const operator = yield* declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
        const { payments, task } = yield* linkedIssue(door);
        withReleased(linear);
        yield* worked(host, task, "owns-mr", PULL);
        for (const [issue, pull] of [
          ["PAY-2", PULL_8],
          ["PAY-3", PULL_9],
        ] as const) {
          const taken = yield* acted(
            door,
            { kind: "linear_intake", issue, project: payments },
            `in-${issue}`,
          );
          yield* worked(host, taken?.task ?? "", "owns-mr", pull);
        }
        const suggested = () => Effect.map(backlogOf(door, payments), (read) => read.suggestion);

        const first = yield* suggested();
        expect(first?.issues).toEqual(["PAY-1"]);

        yield* faked.set(threeMerged(MERGED_8, { [MERGED_8]: [MERGED] }));
        const suggestedSecond = yield* suggested();
        expect(suggestedSecond).toEqual({
          id: expect.any(String),
          hash: expect.any(String),
          state: "Released",
          issues: ["PAY-1", "PAY-2"],
          states: ["Released", "Released"],
        });
        const second = suggestedSecond!;
        expect(second.id).not.toBe(first?.id);
        const stale = yield* operator
          .confirm({ proposal: first?.id ?? "", hash: first?.hash ?? "", request: "stale-yes" })
          .pipe(Effect.flip);
        expect(stale).toMatchObject({
          refused: "not_pending",
          detail: expect.stringContaining("already declined"),
        });
        expect(yield* suggested()).toEqual(second);

        yield* operator.decline({
          proposal: second.id ?? "",
          hash: second.hash ?? "",
          request: "not-now",
        });
        expect(yield* suggested()).toEqual({ ...second, putOff: true });
        expect(yield* suggested()).toEqual({ ...second, putOff: true });

        yield* faked.set(threeMerged(MERGED_9, { [MERGED_9]: [MERGED, MERGED_8] }));
        const third = yield* suggested();
        expect(third?.issues).toEqual(["PAY-1", "PAY-2", "PAY-3"]);
        expect(third?.putOff).toBeUndefined();
        expect(third?.id).not.toBe(second.id);
        const superseded = yield* operator
          .confirm({ proposal: second.id ?? "", hash: second.hash ?? "", request: "late-yes" })
          .pipe(Effect.flip);
        expect(superseded).toMatchObject({ refused: "not_pending" });
        expect(moves()).toEqual([]);
      }),
    ));

  test("two backlog reads at once record one suggestion", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        const { payments, task } = yield* linkedIssue(door);
        yield* worked(host, task, "owns-mr", PULL);
        const [one, two] = yield* Effect.all(
          [backlogOf(door, payments), backlogOf(door, payments)],
          {
            concurrency: 2,
          },
        );
        expect(one.suggestion?.issues).toEqual(["PAY-1"]);
        expect(two.suggestion?.id).toBe(one.suggestion?.id ?? "");
        expect((yield* backlogOf(door, payments)).suggestion?.id).toBe(one.suggestion?.id ?? "");
      }),
    ));

  const operatorOf = (host: Host) =>
    declared(host, { frontDoor: "desktop", from: { client: "mk-pc" } });
  const movedBack = (door: Door, issue: string, request: string) =>
    door.act({ actions: [{ kind: "linear_move_back", issue }], request }).pipe(
      Effect.map(([one]) => one),
      Effect.orDie,
    );

  test("the operator's yes with the second issue left out moves only the first, and the backlog's moved lists only it", () =>
    hosting(bothMerged(), "github", (host) =>
      Effect.gen(function* () {
        const { door, payments, proposal, hash } = yield* finishedIssues(host, true);
        const operator = yield* operatorOf(host);
        const carried = yield* operator.confirm({ proposal, hash, request: "move-1", skip: [1] });
        expect(carried.results).toMatchObject([
          { kind: "linear_complete", state: "applied" },
          { kind: "linear_complete", state: "skipped", note: "left as it is" },
        ]);
        expect(Arr.map(moves(), (one) => one.variables.id)).toEqual([issueId(1)]);
        expect(linearState(2)?.name).toBe("Todo");
        const read = yield* backlogOf(door, payments);
        expect(read.moved).toEqual({
          at: expect.any(String),
          state: "Released",
          issues: [{ id: issueId(1), ref: "PAY-1", canMoveBack: true, state: "Released" }],
        });
        expect(read.suggestion).toBeUndefined();
      }),
    ));

  const shippedOnOps = (n: number) => {
    linear.states.push({
      id: "state-shipped",
      name: "Shipped",
      type: "completed",
      position: 2,
      team: "team-ops",
    });
    const at = Option.getOrThrow(Arr.findFirstIndex(linear.issues, (one) => one.id === issueId(n)));
    linear.issues[at] = { ...linear.issues[at]!, team: "team-ops" };
  };

  test("issues of two teams are suggested to each team's own completed state, and the backlog's moved names each one's", () =>
    hosting(bothMerged(), "github", (host) =>
      Effect.gen(function* () {
        shippedOnOps(2);
        const { door, payments, proposal, hash } = yield* finishedIssues(host, true);
        expect((yield* backlogOf(door, payments)).suggestion?.states).toEqual([
          "Released",
          "Shipped",
        ]);
        yield* (yield* operatorOf(host)).confirm({ proposal, hash, request: "move-1" });
        expect((yield* backlogOf(door, payments)).moved?.issues).toEqual([
          { id: issueId(1), ref: "PAY-1", canMoveBack: true, state: "Released" },
          { id: issueId(2), ref: "PAY-2", canMoveBack: true, state: "Shipped" },
        ]);
      }),
    ));

  test("Not now holds across reads, and the human's later yes confirms the suggestion they put off, once", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host) =>
      Effect.gen(function* () {
        const { door, payments, proposal, hash } = yield* finishedIssues(host, false);
        const operator = yield* operatorOf(host);
        yield* operator.decline({ proposal, hash, request: "not-now" });
        for (const _ of [1, 2]) {
          expect((yield* backlogOf(door, payments)).suggestion).toMatchObject({
            id: proposal,
            putOff: true,
          });
        }
        const carried = yield* operator.confirm({ proposal, hash, request: "move-1" });
        expect(carried.results).toMatchObject([{ kind: "linear_complete", state: "applied" }]);
        expect(linearState(1)?.name).toBe("Released");
        const read = yield* backlogOf(door, payments);
        expect(read.suggestion).toBeUndefined();
        expect(read.moved?.issues).toMatchObject([{ ref: "PAY-1", canMoveBack: true }]);
        const twice = yield* operator
          .confirm({ proposal, hash, request: "move-2" })
          .pipe(Effect.flip);
        expect(twice).toMatchObject({ detail: `"${proposal}" is already confirmed` });
        const late = yield* operator
          .decline({ proposal, hash, request: "not-now-2" })
          .pipe(Effect.flip);
        expect(late).toMatchObject({ detail: `"${proposal}" is already confirmed` });
        expect(moves()).toHaveLength(1);
      }),
    ));

  test("a put-off suggestion keeps its Not now and marks an issue no longer finished stale, and that issue's return is not growth", () =>
    hosting(bothMerged(), "github", (host, faked) =>
      Effect.gen(function* () {
        const { door, payments, proposal, hash } = yield* finishedIssues(host, true);
        const operator = yield* operatorOf(host);
        yield* operator.decline({ proposal, hash, request: "not-now" });
        yield* faked.set(
          mergedPull({
            mrs: [
              { project: PAYMENTS_REPO, iid: "7", state: "merged", mergedSha: MERGED },
              { project: PAYMENTS_REPO, iid: "8", state: "merged", mergedSha: MERGED_8 },
            ],
            environments: production(MERGED),
          }),
        );
        expect((yield* backlogOf(door, payments)).suggestion).toMatchObject({
          id: proposal,
          issues: ["PAY-1", "PAY-2"],
          stale: [1],
          putOff: true,
        });
        yield* faked.set(bothMerged());
        const back = (yield* backlogOf(door, payments)).suggestion;
        expect(back).toMatchObject({ id: proposal, putOff: true });
        expect(back?.stale).toBeUndefined();
      }),
    ));

  test("a put-off suggestion marks an issue stale that lost its release tag, though the backlog leaves it unjudged", () => {
    const tagged = (carried: ReadonlyArray<string>) => {
      const returned: ForgeModel = {
        ...forgeModel("github", PAYMENTS_REPO),
        mrs: [
          { project: PAYMENTS_REPO, iid: "7", state: "merged", mergedSha: MERGED },
          { project: PAYMENTS_REPO, iid: "8", state: "merged", mergedSha: MERGED_8 },
        ],
        releases: [{ tag: "v1.4.0", sha: "be11e5d" }],
        ancestry: { be11e5d: carried },
      };
      return returned;
    };
    return hosting(tagged([MERGED, MERGED_8]), "github", (host, faked) =>
      Effect.gen(function* () {
        const { door, payments, proposal, hash } = yield* finishedIssues(host, true);
        yield* (yield* operatorOf(host)).decline({ proposal, hash, request: "not-now" });
        yield* faked.set(tagged([MERGED]));
        expect(rowOf(yield* backlogOf(door, payments), "PAY-2")?.finished?.verdict).toBe(
          "unjudged",
        );
        expect((yield* backlogOf(door, payments)).suggestion).toMatchObject({
          id: proposal,
          hash,
          stale: [1],
          putOff: true,
        });
      }),
    );
  });

  test("a suggestion names an issue by its current identifier after it moved team, pending and put off alike, keeping its id and hash", () =>
    hosting(bothMerged(), "github", (host) =>
      Effect.gen(function* () {
        const { door, payments, proposal, hash } = yield* finishedIssues(host, true);
        const at = Option.getOrThrow(
          Arr.findFirstIndex(linear.issues, (one) => one.id === issueId(2)),
        );
        linear.issues[at] = { ...linear.issues[at]!, identifier: "OPS-19" };
        const renamed = { id: proposal, hash, issues: ["PAY-1", "OPS-19"] };
        expect((yield* backlogOf(door, payments)).suggestion).toMatchObject(renamed);
        yield* (yield* operatorOf(host)).decline({ proposal, hash, request: "not-now" });
        expect((yield* backlogOf(door, payments)).suggestion).toMatchObject({
          ...renamed,
          putOff: true,
        });
      }),
    ));

  test("a pending suggestion kept while one issue is unjudged marks another that waits stale", () =>
    hosting(
      mergedPull({
        mrs: [
          { project: PAYMENTS_REPO, iid: "7", state: "merged", mergedSha: MERGED },
          { project: PAYMENTS_REPO, iid: "8", state: "merged", mergedSha: MERGED_8 },
          { project: PAYMENTS_REPO, iid: "9", state: "merged", mergedSha: MERGED },
        ],
        environments: production(MERGED_8),
        ancestry: { [MERGED_8]: [MERGED] },
      }),
      "github",
      (host, faked) =>
        Effect.gen(function* () {
          const door = yield* host.door;
          const { payments, task } = yield* linkedIssue(door);
          withReleased(linear);
          yield* worked(host, task, "owns-mr", PULL);
          const second = yield* acted(
            door,
            { kind: "linear_intake", issue: "PAY-2", project: payments },
            "in-PAY-2",
          );
          yield* worked(host, second?.task ?? "", "owns-mr", PULL_8);
          const third = yield* acted(
            door,
            { kind: "linear_intake", issue: "PAY-3", project: payments },
            "in-PAY-3",
          );
          yield* worked(host, third?.task ?? "", "owns-mr", PULL_9);
          const suggestion = (yield* backlogOf(door, payments)).suggestion;
          expect(suggestion?.issues).toEqual(["PAY-1", "PAY-2", "PAY-3"]);
          yield* worked(host, second?.task ?? "", "asks-on-mr", PULL_8);
          yield* faked.set(bothMerged());
          const read = yield* backlogOf(door, payments);
          expect(rowOf(read, "PAY-3")?.finished?.verdict).toBe("unjudged");
          expect(read.suggestion).toMatchObject({
            id: suggestion?.id,
            hash: suggestion?.hash,
            stale: [1],
          });
          expect(read.suggestion?.putOff).toBeUndefined();
        }),
    ));

  test("a yes moves both issues though one changed identifier when it moved team in the same Project", () =>
    hosting(bothMerged(), "github", (host) =>
      Effect.gen(function* () {
        const { proposal, hash } = yield* finishedIssues(host, true);
        const at = Option.getOrThrow(
          Arr.findFirstIndex(linear.issues, (one) => one.id === issueId(2)),
        );
        linear.issues[at] = { ...linear.issues[at]!, identifier: "OPS-19" };
        yield* (yield* operatorOf(host)).confirm({ proposal, hash, request: "move-1" });
        expect(Arr.map(moves(), (one) => one.variables.id)).toEqual([issueId(1), issueId(2)]);
      }),
    ));

  test("a yes to a suggestion no longer current is refused before Linear is written, though no read replaced it", () =>
    hosting(bothMerged(), "github", (host) =>
      Effect.gen(function* () {
        const { second, proposal, hash } = yield* finishedIssues(host, true);
        yield* worked(host, second, "asks-on-mr", PULL_8);
        const operator = yield* operatorOf(host);
        const refused = yield* operator
          .confirm({ proposal, hash, request: "move-1" })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({
          refused: "not_current",
          detail: expect.stringContaining("PAY-2 is no longer finished: A Run is still going"),
        });
        expect(moves()).toHaveLength(0);
        const carried = yield* operator.confirm({ proposal, hash, request: "move-2", skip: [1] });
        expect(carried.results).toMatchObject([
          { kind: "linear_complete", state: "applied" },
          { kind: "linear_complete", state: "skipped" },
        ]);
        expect(Arr.map(moves(), (one) => one.variables.id)).toEqual([issueId(1)]);
      }),
    ));
  test("a yes is refused for an issue that left the Project, though Linear never moved it", () =>
    hosting(bothMerged(), "github", (host) =>
      Effect.gen(function* () {
        const { proposal, hash } = yield* finishedIssues(host, true);
        const at = Option.getOrThrow(
          Arr.findFirstIndex(linear.issues, (one) => one.id === issueId(2)),
        );
        linear.issues[at] = { ...linear.issues[at]!, project: linear.projects[1]!.id };
        const refused = yield* (yield* operatorOf(host))
          .confirm({ proposal, hash, request: "move-1" })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({
          refused: "not_current",
          detail: expect.stringContaining("PAY-2 is no longer in the Project"),
        });
        expect(moves()).toHaveLength(0);
      }),
    ));

  test("a yes is refused for an issue whose Task has a Run going again, even while the forge cannot be read", () =>
    hosting(bothMerged(), "github", (host, faked) =>
      Effect.gen(function* () {
        const { door, payments, second, proposal, hash } = yield* finishedIssues(host, true);
        yield* worked(host, second, "asks-on-mr", PULL_8);
        yield* faked.set({ ...bothMerged(), deploysDown: true });
        const refused = yield* (yield* operatorOf(host))
          .confirm({ proposal, hash, request: "move-1" })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({
          refused: "not_current",
          detail: expect.stringContaining("PAY-2 is no longer finished: A Run is still going"),
        });
        expect(moves()).toHaveLength(0);
        expect(rowOf(yield* backlogOf(door, payments), "PAY-2")?.finished).toMatchObject({
          verdict: "unjudged",
          why: expect.stringContaining("GitHub could not be read"),
        });
      }),
    ));

  test("a yes checks its issues in one Linear read, though they are past the backlog's first page", () =>
    hosting(bothMerged(), "github", (host) =>
      Effect.gen(function* () {
        const { proposal, hash } = yield* finishedIssues(host, true);
        const first = linear.issues[0]!;
        linear.issues.unshift(
          ...Arr.map(Arr.range(1, 50), (n) => ({
            ...first,
            id: `filler-${n}`,
            identifier: `PAY-${100 + n}`,
          })),
        );
        const from = linear.seen.length;
        yield* (yield* operatorOf(host)).confirm({ proposal, hash, request: "move-1" });
        const checks = Arr.filter(
          linear.seen.slice(from),
          (one) => one.operation !== "IssueState" && one.operation !== "MoveIssue",
        );
        expect(checks).toHaveLength(1);
        expect(Arr.map(moves(), (one) => one.variables.id)).toEqual([issueId(1), issueId(2)]);
      }),
    ));

  test("a second yes after a move is answered as already confirmed, even when Linear cannot be read", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host) =>
      Effect.gen(function* () {
        const { proposal, hash } = yield* finishedIssues(host, false);
        const operator = yield* operatorOf(host);
        yield* operator.confirm({ proposal, hash, request: "move-1" });
        linear.faults.push("rate");
        const again = yield* operator
          .confirm({ proposal, hash, request: "move-2" })
          .pipe(Effect.flip);
        expect(again).toMatchObject({ detail: `"${proposal}" is already confirmed` });
        expect(moves()).toHaveLength(1);
      }),
    ));

  test("leaving an action out of a guidance proposal is refused as invalid input and nothing of it is carried out", () =>
    hosting(mergedPull(), "github", (host) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        const payments = yield* created(door, { kind: "project_create", name: "Payments" });
        const chat = yield* declared(host, { frontDoor: "chat" });
        const { proposal } = yield* decodeProposed(
          (yield* chat.propose({
            herd: null,
            interpretation: "a rule for Payments",
            actions: [{ kind: "guidance", project: payments, text: "Keep refunds small" }],
            request: "g-1",
          })).data,
        );
        const operator = yield* operatorOf(host);
        const refused = yield* operator
          .confirm({ proposal: proposal.id, hash: proposal.hash, request: "yes-1", skip: [0] })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ _tag: "ProposalRefused", refused: "invalid_input" });
        expect(yield* operator.guidance({ project: payments })).toMatchObject([
          { id: proposal.id, state: "pending" },
        ]);
      }),
    ));

  test("the operator's move back returns the issue to its earlier state, and the backlog's moved then says it cannot be moved back again", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host) =>
      Effect.gen(function* () {
        const { door, payments, proposal, hash } = yield* finishedIssues(host, false);
        const operator = yield* operatorOf(host);
        yield* operator.confirm({ proposal, hash, request: "move-1" });
        const back = yield* movedBack(operator, "PAY-1", "back-1");
        expect(back).toMatchObject({ kind: "linear_move_back", state: "applied" });
        expect(Arr.map(moves(), (one) => [one.variables.id, one.variables.stateId])).toEqual([
          [issueId(1), "state-released"],
          [issueId(1), "state-unstarted"],
        ]);
        expect(linearState(1)?.name).toBe("Todo");
        expect((yield* backlogOf(door, payments)).moved?.issues).toEqual([
          { id: issueId(1), ref: "PAY-1", canMoveBack: false, state: "Released" },
        ]);
      }),
    ));

  test("moving back an issue someone moved in Linear since is refused naming its state now, and Linear is not written", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host) =>
      Effect.gen(function* () {
        const { proposal, hash } = yield* finishedIssues(host, false);
        const operator = yield* operatorOf(host);
        yield* operator.confirm({ proposal, hash, request: "move-1" });
        setLinearState(1, { id: "state-started", name: "In Progress", type: "started" });
        const back = yield* movedBack(operator, issueId(1), "back-1");
        expect(back).toMatchObject({
          kind: "linear_move_back",
          state: "failed",
          note: expect.stringContaining("In Progress"),
        });
        expect(moves()).toHaveLength(1);
        expect(linearState(1)?.name).toBe("In Progress");
      }),
    ));

  test("an agent's move back is refused with the reason, and chat carrying the human's words moves it back", () =>
    hosting(mergedPull({ environments: production(MERGED) }), "github", (host) =>
      Effect.gen(function* () {
        yield* registerAgent(
          { session: null, workspaceId: null, cwd: rig.projectDir },
          {
            role: "implementer",
            agent: "build-1",
            paneId: "p-1",
            workspaceId: null,
            runId: "run-1",
            workflow: "implement",
            at: "2026-11-04T09:00:00.000Z",
          },
        );
        const { proposal, hash } = yield* finishedIssues(host, false);
        yield* (yield* operatorOf(host)).confirm({ proposal, hash, request: "move-1" });
        const agent = yield* declared(host, { frontDoor: "agent", from: { agent: "build-1" } });
        expect(yield* movedBack(agent, "PAY-1", "agent-back")).toMatchObject({
          state: "skipped",
          note: expect.stringContaining("cannot carry out linear_move_back"),
        });
        expect(moves()).toHaveLength(1);

        const chat = yield* declared(host, {
          frontDoor: "chat",
          conversation: "flock@mk-pc",
          said: "undo that",
        });
        expect(yield* movedBack(chat, "PAY-1", "chat-back")).toMatchObject({ state: "applied" });
        expect(linearState(1)?.name).toBe("Todo");
      }),
    ));

  test("an issue moved back is not suggested again, and the next finished issue's suggestion holds across reads until the human's yes", () =>
    hosting(threeMerged(MERGED, {}), "github", (host, faked) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        const operator = yield* operatorOf(host);
        const { payments, task } = yield* linkedIssue(door);
        withReleased(linear);
        yield* worked(host, task, "owns-mr", PULL);
        const taken = yield* acted(
          door,
          { kind: "linear_intake", issue: "PAY-2", project: payments },
          "in-PAY-2",
        );
        yield* worked(host, taken?.task ?? "", "owns-mr", PULL_8);
        const suggested = () => Effect.map(backlogOf(door, payments), (read) => read.suggestion);

        const first = yield* suggested();
        expect(first?.issues).toEqual(["PAY-1"]);
        yield* operator.confirm({
          proposal: first?.id ?? "",
          hash: first?.hash ?? "",
          request: "yes-1",
        });
        yield* movedBack(operator, "PAY-1", "back-1");
        expect(yield* suggested()).toBeUndefined();

        yield* faked.set(threeMerged(MERGED_8, { [MERGED_8]: [MERGED] }));
        const next = yield* suggested();
        expect(next?.issues).toEqual(["PAY-2"]);
        expect(yield* suggested()).toEqual(next);
        const carried = yield* operator.confirm({
          proposal: next?.id ?? "",
          hash: next?.hash ?? "",
          request: "yes-2",
        });
        expect(carried.results).toMatchObject([{ kind: "linear_complete", state: "applied" }]);
        expect(linearState(1)?.name).toBe("Todo");
      }),
    ));

  test("the host says it can move finished issues", () =>
    hosting(mergedPull(), "github", (host) =>
      Effect.gen(function* () {
        const door = yield* host.door;
        expect(yield* door.capabilities()).toMatchObject({ finishedIssues: true });
      }),
    ));

  if (share === 0) {
    describe("collie confirm --skip at a terminal", () => {
      const served = standIn();
      let suggested: ProjectBacklog["suggestion"];
      let confirmed: unknown;

      beforeAll(
        () =>
          proves(
            "collie-backlog-skip-",
            (world) =>
              Effect.gen(function* () {
                const server = yield* Effect.acquireRelease(
                  Effect.sync(() => Bun.serve({ port: 0, fetch: answerLinear(served) })),
                  (one) => Effect.promise(() => one.stop(true)),
                );
                const fs = yield* FileSystem.FileSystem;
                yield* fs.makeDirectory(`${world.home}/.config/linear`, { recursive: true });
                yield* fs.writeFileString(
                  `${world.home}/.config/linear/env`,
                  `LINEAR_API_KEY=${served.key}\nLINEAR_API_URL=http://127.0.0.1:${server.port}/graphql\n`,
                );
                const bin = yield* Effect.acquireRelease(
                  FakeBin.make(`${world.home}/bin`),
                  (made) => made.restore(),
                );
                const api = yield* serveForges(yield* forgeOnPath(bin, "github", bothMerged()));
                yield* bin.restore();
                const env = { PATH: `${bin.dir}:${Bun.env.PATH}`, COLLIE_FORGE_API: api };
                const decoded = <S extends Schema.Top>(schema: S, args: ReadonlyArray<string>) =>
                  Effect.flatMap(collie(world, args, env), (said) =>
                    Schema.decodeUnknownEffect(schema)(said.envelope.data).pipe(Effect.orDie),
                  );
                const { project: payments } = yield* decoded(
                  Schema.Struct({ project: Schema.String }),
                  [
                    "project",
                    "create",
                    "--name",
                    "Payments",
                    "--linear",
                    PAYMENTS_LINEAR,
                    "--repository",
                    PAYMENTS_REPO,
                  ],
                );
                for (const [issue, pull] of [
                  ["PAY-1", PULL],
                  ["PAY-2", PULL_8],
                ] as const) {
                  const { task } = yield* decoded(Schema.Struct({ task: Schema.String }), [
                    "task",
                    "intake",
                    "--issue",
                    issue,
                    "--project",
                    payments,
                  ]);
                  const { runId } = yield* decoded(Schema.Struct({ runId: Schema.String }), [
                    "run",
                    "start",
                    "owns-mr",
                    "--input",
                    `mr=${pull}`,
                    "--task",
                    task,
                  ]);
                  yield* collie(world, ["run", "wait", runId], env);
                }
                const { suggestion } = yield* decoded(ProjectBacklog, [
                  "project",
                  "backlog",
                  "--project",
                  payments,
                ]);
                suggested = suggestion;
                const answered = yield* collieAtTerminal(world, [
                  "--json",
                  "confirm",
                  suggestion?.id ?? "",
                  "--hash",
                  suggestion?.hash ?? "",
                  "--skip",
                  "1",
                ]);
                confirmed = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
                  answered.output,
                );
              }),
            ["owns-mr.workflow.ts"],
          ),
        // WARNING: a host the CLI starts and two Runs on a loaded machine are readiness, not the confirm under test.
        120_000,
      );

      bunTest("leaves the named actions out as the confirm RPC does", () => {
        expect(suggested?.issues).toEqual(["PAY-1", "PAY-2"]);
        expect(confirmed).toMatchObject({
          ok: true,
          data: {
            results: [
              { kind: "linear_complete", state: "applied" },
              { kind: "linear_complete", state: "skipped", note: "left as it is" },
            ],
          },
        });
        expect(
          Arr.flatMap(served.seen, (one) =>
            one.operation === "MoveIssue" ? [one.variables.id] : [],
          ),
        ).toEqual([issueId(1)]);
      });
    });
  }
};
