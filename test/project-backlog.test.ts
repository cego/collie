import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Config, Effect, FileSystem, Schema } from "effect";
import { http, passthrough } from "msw";
import { setupServer } from "msw/node";
import { readAudit } from "../src/audit";
import { BoardMessage, ProjectBacklog } from "../src/board-model";
import type { BoardSnapshot } from "../src/board-model";
import { writeConfigValue } from "../src/config";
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
      const taken = yield* acted(
        agent,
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
  test(`a ${forge} repository with no production environment is finished by a release tag that contains the merge, and unjudged without one`, () => {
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

        yield* faked.set(model({ releases: [{ tag: "v1.3.0", sha: "01dbe11" }] }));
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
        const human = yield* collieAtTerminal(world, ["project", "backlog", "--project", payments]);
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
