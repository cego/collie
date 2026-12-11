import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { expect, test } from "bun:test";
import * as Str from "effect/String";
import { Effect, FileSystem, Option, Order, Predicate, Schema } from "effect";
import { BoardMessage } from "../src/board-model";
import { Wired } from "../src/publication";
import { connect } from "../src/host";
import type { HostClient } from "../src/host";
import { FakeBin } from "./support/bin";
import { forgeOnPath, serveForges } from "./support/forge";
import type { FakeMr } from "./support/forge";
import { until } from "./support/host";
import { registerAgent } from "../src/registry";
import { recordsAt } from "./support/records";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";
import { acted, created, doorAs, git, shop } from "./shared-branches.test-utils";
import type { Door } from "./shared-branches.test-utils";

const SHARED = "feature/checkout-v2";
const mrUrl = (iid: string) => `https://github.com/cego/shop/pull/${iid}`;
const mrOf = (iid: string, targetBranch: string, state: FakeMr["state"] = "open") => {
  const made: FakeMr = {
    project: "github.com/cego/shop",
    iid,
    state,
    targetBranch,
    sourceBranch: `mk/${iid}`,
    head: `head${iid}`,
  };
  return made;
};

const UNIT = '[{"name":"unit","executable":"true","argv":[],"cwd":"worktree"}]';

const CARRIES = `import implement from "${import.meta.dir}/../workflows/implement.workflow.ts";
import { Host, Run, defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

const SHIPPING = new Set(["release", "merge", "stage"]);

export default defineWorkflow({
  id: "carries",
  title: "Carry a merge request",
  input: Schema.Struct({ mr: Schema.String, onto: Schema.optionalKey(Schema.String) }),
  hints: { mr: "goal", onto: "target-branch" },
  output: Schema.String,
  followUps: [
    ...implement.followUps
      .filter((one) => SHIPPING.has(one.id))
      .map(({ connections: _, ...one }) => one),
    { id: "again", title: "Carry it again", workflow: "self", when: "always", inputs: { mr: "started-with" } },
  ],
  run: ({ input }) =>
    Effect.gen(function* () {
      yield* (yield* Host).mergeRequest((yield* Run).id, input.mr);
      return input.mr;
    }),
});
`;

const sharedShop = Effect.fn("test.sharedShop")(function* (
  world: World,
  mrs: ReadonlyArray<FakeMr>,
) {
  const { checkout, origin } = yield* shop(world);
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(`${checkout}/.collie`, { recursive: true });
  yield* fs.writeFileString(`${checkout}/.collie/verify.json`, UNIT);
  yield* git(checkout, "add", ".collie/verify.json");
  yield* git(checkout, "commit", "-q", "-m", "Name the shop's Checks");
  yield* git(checkout, "push", "-q", "origin", "master");
  // WARNING: insteadOf rewrites origin's URL as git reads it, so the forge project is named by an upstream it does not rewrite.
  yield* git(checkout, "remote", "add", "upstream", "git@github.com:cego/shop.git");
  yield* fs.makeDirectory(`${world.config}/verify/github.com/cego`, { recursive: true });
  yield* fs.writeFileString(`${world.config}/verify/github.com/cego/shop.json`, UNIT);
  yield* fs.writeFileString(`${world.user}/carries.workflow.ts`, CARRIES);
  yield* fs.makeDirectory(`${world.home}/.config/helle`, { recursive: true });
  yield* fs.writeFileString(`${world.home}/.config/helle/env`, "HELLE_API_TOKEN=fixture-token\n");
  for (const shipped of ["release", "stage", "shared-branch"]) {
    yield* fs.writeFileString(
      `${world.user}/${shipped}.workflow.ts`,
      `export { default } from "${import.meta.dir}/../workflows/${shipped}.workflow.ts";\n`,
    );
  }
  const bin = yield* Effect.acquireRelease(FakeBin.make(`${world.home}/bin`), (made) =>
    made.restore(),
  );
  const forge = yield* forgeOnPath(bin, "github", {
    installed: true,
    loggedIn: ["github.com"],
    login: "mk",
    mrs,
  });
  const api = yield* serveForges(forge);
  const helle = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ port: 0, fetch: () => Response.json({ user_id: "mk" }) })),
    (server) => Effect.promise(() => server.stop(true)),
  );
  yield* bin.restore();
  const env = {
    PATH: `${bin.dir}:${Bun.env.PATH}`,
    COLLIE_FORGE_API: api,
    COLLIE_HELLE_URL: `http://127.0.0.1:${helle.port}`,
  };
  const door = yield* doorAs(world, { frontDoor: "desktop", from: { client: "mk-pc" } }, env);
  const project = yield* created(door, "Shop", "github.com/cego/shop");
  for (const name of ["Checkout v2", "Search"]) {
    expect(
      (yield* acted(door, { kind: "project_shared_branch", project, name }, `share-${name}`))
        ?.state,
    ).toBe("applied");
  }
  return { door, project, forge, checkout, origin, client: yield* connect(world.state) };
});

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

// WARNING: a listing reads only what the host last read from the forge, so each waits for that read.
const carried = Effect.fn("test.carried")(function* (
  client: HostClient,
  door: Door,
  world: World,
  iids: ReadonlyArray<string>,
) {
  const runs = yield* Effect.forEach(iids, (iid) =>
    Effect.map(
      client.start({
        project: world.project,
        id: "carries",
        request: `carry-${iid}`,
        input: { mr: mrUrl(iid) },
      }),
      ({ runId }) => runId,
    ),
  );
  yield* Effect.forEach(
    runs,
    (runId) =>
      until(
        () => cardOf(door, runId),
        (card) => (card?.mrState ?? null) !== null,
      ),
    { concurrency: "unbounded" },
  );
  return runs;
});

const shipping = (client: HostClient, runId: string) =>
  Effect.map(client.offers({ runId }), (offers) =>
    Rec.fromEntries(
      Arr.flatMap(offers, (one) =>
        one.id === "again" ? [] : [[one.id, one.unavailable === null] as const],
      ),
    ),
  );

test("a Task whose merge request targets a Project's shared branch offers Merge and neither Release nor Stage, and one targeting master offers all three", () =>
  proves(
    "collie-shared-offers-",
    (world) =>
      Effect.gen(function* () {
        const { client, door } = yield* sharedShop(world, [mrOf("7", SHARED), mrOf("8", "master")]);
        const [onShared = "", onMaster = ""] = yield* carried(client, door, world, ["7", "8"]);

        expect(yield* shipping(client, onShared)).toEqual({
          release: false,
          merge: true,
          stage: false,
        });
        expect(yield* shipping(client, onMaster)).toEqual({
          release: true,
          merge: true,
          stage: true,
        });
      }).pipe(Effect.orDie),
    [],
  ));

const REFUSED = `Release and Stage happen on ${SHARED}'s final merge request`;
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const shippingRuns = (client: HostClient) =>
  Effect.map(client.runs({ _tag: "live" }), (rows) =>
    Arr.filter(rows, (row) => row.workflow === "release" || row.workflow === "stage"),
  );

test("release and stage started on a shared-branch merge request are refused naming its final merge request, from Desktop, the CLI and an agent alike, before any claim or forge write", () =>
  proves(
    "collie-shared-refused-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { client, door, forge } = yield* sharedShop(world, [mrOf("7", SHARED)]);
        yield* registerAgent(
          { session: null, workspaceId: null, cwd: world.project },
          {
            role: "implementer",
            agent: "builder",
            paneId: "p-1",
            workspaceId: null,
            runId: "run-agent",
            workflow: "plain",
            at: "2026-12-11T00:00:00.000Z",
          },
        ).pipe(Effect.provide(recordsAt(world.state)));
        const mr = mrUrl("7");
        const asked: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]> = [
          ["release", { mr, ship: "release" }],
          ["stage", { mr }],
        ];
        for (const [workflow, inputs] of asked) {
          const desktop = yield* acted(
            door,
            { kind: "start", workflow, workspace: world.project, inputs },
            `desktop-${workflow}`,
          );
          expect(desktop).toMatchObject({ state: "applied" });
          const cli = yield* collie(world, [
            "run",
            "start",
            workflow,
            ...Arr.flatMap(Rec.toEntries(inputs), ([name, value]) => [
              "--input",
              `${name}=${value}`,
            ]),
            "--request-id",
            `cli-${workflow}`,
          ]);
          expect(cli.envelope.ok).toBe(true);
          const input = yield* encode({
            actions: [{ kind: "start", workflow, workspace: world.project, inputs }],
          });
          yield* collie(world, ["tools", "call", "collie_do", "--input", input], {
            COLLIE_RUN: "run-agent",
            COLLIE_AGENT: "builder",
          });
        }

        const ended = yield* until(
          () => shippingRuns(client),
          (rows) => rows.length === 6 && Arr.every(rows, (row) => row.status.status === "failed"),
        );
        expect(
          Arr.sort(
            Arr.map(
              ended,
              (row) =>
                `${row.workflow}: ${row.status.status === "failed" ? row.status.reason : row.status.status}`,
            ),
            Order.String,
          ),
        ).toEqual([
          `release: ${REFUSED}`,
          `release: ${REFUSED}`,
          `release: ${REFUSED}`,
          `stage: ${REFUSED}`,
          `stage: ${REFUSED}`,
          `stage: ${REFUSED}`,
        ]);
        const writes = Arr.filter(
          forge.requests(),
          (one) =>
            one.method !== "GET" &&
            !(
              Predicate.hasProperty(one.body, "query") &&
              Predicate.isString(one.body.query) &&
              Str.startsWith("query(")(one.body.query)
            ),
        );
        expect(writes).toEqual([]);
        for (const row of ended) {
          expect(yield* fs.exists(`${world.state}/runs/${row.runId}/helle.json`)).toBe(false);
        }
      }).pipe(Effect.orDie),
    [],
  ));

test("release with ship: merge on a shared-branch merge request is admitted and takes the merge request", () =>
  proves(
    "collie-shared-merge-",
    (world) =>
      Effect.gen(function* () {
        const { client } = yield* sharedShop(world, [mrOf("7", SHARED)]);
        const { runId } = yield* client.start({
          project: world.project,
          id: "release",
          request: "merge-7",
          input: { mr: mrUrl("7"), ship: "merge" },
        });
        const view = yield* until(
          () => client.run({ runId }),
          (seen) => seen?.mr === mrUrl("7") || seen?.status.status === "failed",
        );
        expect(view?.status.status === "failed" ? view.status.reason : "").not.toContain(REFUSED);
        expect(view?.mr).toBe(mrUrl("7"));
      }).pipe(Effect.orDie),
    [],
  ));

test("a Task's card names the shared branch its merge request targets while open and once Landed, and a Task merged into master names none", () =>
  proves(
    "collie-shared-target-",
    (world) =>
      Effect.gen(function* () {
        const { client, door } = yield* sharedShop(world, [
          mrOf("7", SHARED),
          mrOf("9", SHARED, "merged"),
          mrOf("8", "master", "merged"),
        ]);
        const faceOf = (runId: string) =>
          Effect.map(cardOf(door, runId), (card) => ({
            landed: card?.landed,
            target: card?.target,
          }));
        const [open = "", merged = "", master = ""] = yield* carried(client, door, world, [
          "7",
          "9",
          "8",
        ]);

        expect(yield* faceOf(open)).toEqual({
          landed: false,
          target: { branch: SHARED, shared: "Checkout v2" },
        });
        expect(
          yield* until(
            () => faceOf(merged),
            (face) => face.landed === true,
          ),
        ).toEqual({ landed: true, target: { branch: SHARED, shared: "Checkout v2" } });
        expect(
          yield* until(
            () => faceOf(master),
            (face) => face.landed === true,
          ),
        ).toEqual({ landed: true, target: undefined });
      }).pipe(Effect.orDie),
    [],
  ));

test("a Run given onto a shared branch whose merge request the forge reads as targeting its blocker's branch names the shared branch on its card and offers neither Release nor Stage", () =>
  proves(
    "collie-shared-onto-card-",
    (world) =>
      Effect.gen(function* () {
        const { client, door, checkout } = yield* sharedShop(world, [mrOf("7", "mk/blocker")]);
        const { runId } = yield* client.start({
          project: checkout,
          id: "carries",
          request: "carry-onto",
          input: { mr: mrUrl("7"), onto: SHARED },
        });
        const card = yield* until(
          () => cardOf(door, runId),
          (seen) => (seen?.mrState ?? null) !== null,
        );

        expect(card?.target).toEqual({ branch: SHARED, shared: "Checkout v2" });
        expect(yield* shipping(client, runId)).toEqual({
          release: false,
          merge: true,
          stage: false,
        });
      }).pipe(Effect.orDie),
    [],
  ));

const drawnOnto = Schema.decodeUnknownOption(
  Schema.Struct({ properties: Schema.Struct({ onto: Schema.Struct({ anyOf: Schema.Json }) }) }),
);
const ontoChoices = (client: HostClient, runId: string) =>
  Effect.map(client.offers({ runId }), (offers) =>
    Option.getOrUndefined(
      Option.map(
        Option.flatMap(
          Arr.findFirst(offers, (one) => one.id === "again"),
          (again) => drawnOnto(again.arguments),
        ),
        (drawn) => drawn.properties.onto.anyOf,
      ),
    ),
  );

test("the onto offer argument lists the default branch first, then the Task's Project's shared branches, and the default branch alone for a Task in no Project", () =>
  proves(
    "collie-shared-onto-",
    (world) =>
      Effect.gen(function* () {
        const { client, door, project, checkout } = yield* sharedShop(world, [mrOf("7", SHARED)]);
        const task =
          (yield* acted(
            door,
            { kind: "create_task", instruction: "Carry the checkout", project },
            "task-shop",
          ))?.task ?? "";
        const { runId: inShop } = yield* door.start({
          project: checkout,
          id: "carries",
          request: "carry-shop",
          input: { mr: mrUrl("7") },
          task,
        });
        yield* until(
          () => client.run({ runId: inShop }),
          (view) => view?.status.status === "complete",
        );
        expect((yield* cardOf(door, inShop))?.projectId?.id).toBe(project);
        expect(yield* ontoChoices(client, inShop)).toEqual([
          { const: "", title: "master · the default branch" },
          { const: SHARED, title: "Checkout v2" },
          { const: "feature/search", title: "Search" },
        ]);

        const elsewhere = `${world.home}/elsewhere`;
        yield* git(world.home, "init", "-q", "-b", "master", elsewhere);
        yield* git(elsewhere, "commit", "-q", "--allow-empty", "-m", "first");
        const { runId: alone } = yield* client.start({
          project: elsewhere,
          id: "carries",
          request: "carry-alone",
          input: { mr: mrUrl("7") },
        });
        yield* until(
          () => client.run({ runId: alone }),
          (view) => view?.status.status === "complete",
        );
        expect(yield* ontoChoices(client, alone)).toEqual([
          { const: "", title: "master · the default branch" },
        ]);
      }).pipe(Effect.orDie),
    [],
  ));

const kept = (client: HostClient, checkout: string, request: string, final?: "true") =>
  Effect.map(
    client.start({
      project: checkout,
      id: "shared-branch",
      request,
      taskLabel: `Keep ${SHARED} current`,
      input: final === undefined ? { shared: SHARED } : { shared: SHARED, final },
    }),
    ({ runId }) => runId,
  );
const viewOf = (client: HostClient, runId: string) =>
  client.run({ runId }).pipe(
    Effect.orDie,
    Effect.filterOrElse(Predicate.isNotNull, () => Effect.die(new Error(`no Run ${runId}`))),
  );
const ended = (client: HostClient, runId: string) =>
  until(
    () => viewOf(client, runId),
    (view) => view.status.status !== "pending" && view.status.status !== "suspended",
  );
const moved = Effect.fn("test.moved")(function* (checkout: string) {
  yield* (yield* FileSystem.FileSystem).writeFileString(`${checkout}/moved.txt`, "moved\n");
  yield* git(checkout, "add", "moved.txt");
  yield* git(checkout, "commit", "-q", "-m", "Move master on");
  yield* git(checkout, "push", "-q", "origin", "master");
});

const PROTECTED = "GitLab: You are not allowed to push code to protected branches on this project.";

test("a shared-branch Run whose push origin refuses as a protected branch parks for a human with the forge's reason, and origin's shared branch stays where it was", () =>
  proves(
    "collie-shared-protected-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { client, checkout, origin } = yield* sharedShop(world, []);
        yield* moved(checkout);
        const before = yield* git(origin, "rev-parse", SHARED);
        yield* fs.writeFileString(
          `${origin}/hooks/pre-receive`,
          `#!/bin/sh\necho "${PROTECTED}" >&2\nexit 1\n`,
        );
        yield* fs.chmod(`${origin}/hooks/pre-receive`, 0o755);

        const runId = yield* kept(client, checkout, "keep-protected");
        const view = yield* until(
          () => viewOf(client, runId),
          (one) => one.parked !== null,
        );

        expect(view.parked).toContain(PROTECTED);
        expect(view.park?.kind).toBe("needs-you");
        expect(yield* git(origin, "rev-parse", SHARED)).toBe(before);
      }).pipe(Effect.orDie),
    [],
  ));

test("shared-branch Runs on one shared branch are one Task, which offers Release, Merge and Stage on the final merge request and is not Landed while it is open", () =>
  proves(
    "collie-shared-final-",
    (world) =>
      Effect.gen(function* () {
        const { client, door, checkout, forge } = yield* sharedShop(world, []);
        yield* moved(checkout);

        const current = yield* kept(client, checkout, "keep-current");
        expect((yield* ended(client, current)).status.status).toBe("complete");
        const final = yield* kept(client, checkout, "keep-final", "true");
        expect((yield* ended(client, final)).status.status).toBe("complete");

        const opened = Arr.filter((yield* forge.model()).mrs, (one) => one.sourceBranch === SHARED);
        expect(Arr.map(opened, (one) => [one.targetBranch, one.state])).toEqual([
          ["master", "open"],
        ]);
        const card = yield* until(
          () => cardOf(door, final),
          (one) => (one?.mrState ?? null) !== null,
        );
        expect(card?.runs).toEqual(expect.arrayContaining([current, final]));
        expect(card?.mr).toBe(mrUrl(opened[0]?.iid ?? ""));
        expect(card?.landed).toBe(false);
        expect(yield* shipping(client, final)).toEqual({ release: true, merge: true, stage: true });
      }).pipe(Effect.orDie),
    [],
  ));

test("sharedBranches names each Task merging into a shared branch with its merge request's state, the shared branch's own Task and final merge request, and is ready only when every Task is merged in and it is not behind", () =>
  proves(
    "collie-shared-tasks-",
    (world) =>
      Effect.gen(function* () {
        const { client, door, project, checkout } = yield* sharedShop(world, [
          mrOf("7", SHARED),
          mrOf("8", "feature/search", "merged"),
        ]);
        const [open = "", merged = ""] = yield* carried(client, door, world, ["7", "8"]);
        const final = yield* kept(client, checkout, "keep-final", "true");
        expect((yield* ended(client, final)).status.status).toBe("complete");
        const finalCard = yield* until(
          () => cardOf(door, final),
          (one) => (one?.mr ?? null) !== null,
        );
        const taskOf = (runId: string) => Effect.map(cardOf(door, runId), (one) => one?.id);

        const read = yield* door.sharedBranches({ project }).pipe(Effect.orDie);
        const byBranch = Rec.fromEntries(
          Arr.map(read.branches, (one) => [one.branch, one] as const),
        );
        expect(byBranch[SHARED]).toMatchObject({
          tasks: [{ task: yield* taskOf(open), mr: mrUrl("7"), state: "open" }],
          final: { task: finalCard?.id, mr: finalCard?.mr },
          ready: false,
        });
        expect(byBranch["feature/search"]).toMatchObject({
          tasks: [{ task: yield* taskOf(merged), mr: mrUrl("8"), state: "merged" }],
          final: null,
          ready: true,
        });
      }).pipe(Effect.orDie),
    [],
  ));
