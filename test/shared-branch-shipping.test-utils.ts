import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { expect } from "bun:test";
import * as Str from "effect/String";
import { Effect, FileSystem, Option, Order, Predicate, Schema, Stream } from "effect";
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
import { acted, commit, created, doorAs, git, shop } from "./shared-branches.test-utils";
import type { Door } from "./shared-branches.test-utils";
import { shardedTest } from "./support/sharded";

export const SHARES = 3;

export const register = (share: number) => {
  const test = shardedTest(share, SHARES);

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
  const CI_ONLY =
    '[{"name":"ci-tests","executable":"true","argv":[],"cwd":"worktree","ci":"ci-tests"}]';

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

  const AIMS = `import { defineWorkflow } from "collie";
import { Effect, Schema } from "effect";

export default defineWorkflow({
  id: "aims",
  title: "Aim at a branch",
  input: Schema.Struct({ goal: Schema.String, onto: Schema.String }),
  hints: { goal: "goal", onto: "target-branch" },
  output: Schema.String,
  run: ({ input }) => Effect.succeed(input.onto),
});
`;

  const sharedShop = Effect.fn("test.sharedShop")(function* (
    world: World,
    mrs: ReadonlyArray<FakeMr>,
    checks: string = UNIT,
  ) {
    const { checkout, origin } = yield* shop(world);
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${checkout}/.collie`, { recursive: true });
    yield* fs.writeFileString(`${checkout}/.collie/verify.json`, checks);
    yield* git(checkout, "add", ".collie/verify.json");
    yield* git(checkout, "commit", "-q", "-m", "Name the shop's Checks");
    yield* git(checkout, "push", "-q", "origin", "master");
    // WARNING: insteadOf rewrites origin's URL as git reads it, so the forge project is named by an upstream it does not rewrite.
    yield* git(checkout, "remote", "add", "upstream", "git@github.com:cego/shop.git");
    yield* fs.makeDirectory(`${world.config}/verify/github.com/cego`, { recursive: true });
    yield* fs.writeFileString(`${world.config}/verify/github.com/cego/shop.json`, checks);
    yield* fs.writeFileString(`${world.user}/carries.workflow.ts`, CARRIES);
    yield* fs.writeFileString(`${world.user}/aims.workflow.ts`, AIMS);
    yield* fs.makeDirectory(`${world.home}/.config/helle`, { recursive: true });
    yield* fs.writeFileString(`${world.home}/.config/helle/env`, "HELLE_API_TOKEN=fixture-token\n");
    for (const shipped of ["release", "stage", "shared-branch", "revert-merge"]) {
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
      COLLIE_HOST_MERGES_EVERY: "200 millis",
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
        Effect.gen(function* () {
          yield* until(
            () => client.run({ runId }),
            (view) => view?.status.status === "complete",
          );
          yield* until(
            () => cardOf(door, runId),
            (card) => (card?.mrState ?? null) !== null,
          );
        }),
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
          const { client, door } = yield* sharedShop(world, [
            mrOf("7", SHARED),
            mrOf("8", "master"),
          ]);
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
          yield* until(
            () => client.run({ runId }),
            (view) => view?.status.status === "complete",
          );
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
    Schema.Struct({
      required: Schema.Array(Schema.String),
      properties: Schema.Struct({
        onto: Schema.Struct({ title: Schema.String, default: Schema.Json, anyOf: Schema.Json }),
      }),
    }),
  );
  const ontoChoices = (client: HostClient, runId: string) =>
    Effect.map(client.offers({ runId }), (offers) =>
      Option.getOrUndefined(
        Option.map(
          Option.flatMap(
            Arr.findFirst(offers, (one) => one.id === "again"),
            (again) => drawnOnto(again.arguments),
          ),
          ({ required, properties: { onto } }) =>
            onto.title === "Merge into" && required.includes("onto")
              ? { chosen: onto.default, anyOf: onto.anyOf }
              : onto,
        ),
      ),
    );

  test("the onto offer argument names the default branch first, then the Task's Project's shared branches, and chooses where a follow-up naming none would merge, offering that branch even when no Project shares it", () =>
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
          expect(
            (yield* until(
              () => cardOf(door, inShop),
              (seen) => (seen?.mrState ?? null) !== null,
            ))?.projectId?.id,
          ).toBe(project);
          const shopChoices = [
            { const: "master", title: "master · the default branch" },
            { const: SHARED, title: "Checkout v2" },
            { const: "feature/search", title: "Search" },
          ];
          expect(yield* ontoChoices(client, inShop)).toEqual({
            chosen: SHARED,
            anyOf: shopChoices,
          });

          const into =
            (yield* acted(
              door,
              { kind: "create_task", instruction: "Carry into the branch", project, onto: SHARED },
              "task-into",
            ))?.task ?? "";
          const { runId: inBranch } = yield* door.start({
            project: checkout,
            id: "carries",
            request: "carry-into",
            input: { mr: mrUrl("7") },
            task: into,
          });
          yield* until(
            () => client.run({ runId: inBranch }),
            (view) => view?.status.status === "complete",
          );
          expect(yield* ontoChoices(client, inBranch)).toEqual({
            chosen: SHARED,
            anyOf: shopChoices,
          });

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
          expect(yield* ontoChoices(client, alone)).toEqual({
            chosen: SHARED,
            anyOf: [
              { const: "master", title: "master · the default branch" },
              { const: SHARED, title: SHARED },
            ],
          });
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

  const PROTECTED =
    "GitLab: You are not allowed to push code to protected branches on this project.";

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

          const opened = Arr.filter(
            (yield* forge.model()).mrs,
            (one) => one.sourceBranch === SHARED,
          );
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
          const offered = yield* until(
            () =>
              Effect.map(client.offers({ runId: final }), (offers) => ({
                ready: Arr.every(
                  offers,
                  (one) =>
                    one.unavailable === null ||
                    !Str.includes("is still being read")(one.unavailable),
                ),
                shipping: Rec.fromEntries(
                  Arr.flatMap(offers, (one) =>
                    one.id === "again" ? [] : [[one.id, one.unavailable === null] as const],
                  ),
                ),
              })),
            (seen) => seen.ready && seen.shipping.merge === true,
          );
          expect(offered.shipping).toEqual({
            release: true,
            merge: true,
            stage: true,
          });
        }).pipe(Effect.orDie),
      [],
    ));

  const filedRun = Effect.fn("test.filedRun")(function* (
    door: Door,
    checkout: string,
    project: string,
    request: string,
    id: string,
    input: Readonly<Record<string, string>>,
  ) {
    const task =
      (yield* acted(
        door,
        { kind: "create_task", instruction: request, project },
        `task-${request}`,
      ))?.task ?? "";
    const { runId } = yield* door
      .start({ project: checkout, id, request, input, task })
      .pipe(Effect.orDie);
    return { task, runId };
  });

  test("sharedBranches names every Task merging into a shared branch, filed in its Project or not, the directly started shared branch's own Task and final merge request, and is ready only once every Task is merged and nothing is behind", () =>
    proves(
      "collie-shared-tasks-",
      (world) =>
        Effect.gen(function* () {
          const { client, door, project, checkout, forge } = yield* sharedShop(world, [
            mrOf("7", SHARED),
            mrOf("8", SHARED, "merged"),
            mrOf("9", SHARED),
          ]);
          const open = yield* filedRun(door, checkout, project, "carry-7", "carries", {
            mr: mrUrl("7"),
          });
          const merged = yield* filedRun(door, checkout, project, "carry-8", "carries", {
            mr: mrUrl("8"),
          });
          const unfiled = yield* door
            .start({
              project: checkout,
              id: "carries",
              request: "carry-9",
              input: { mr: mrUrl("9") },
            })
            .pipe(Effect.orDie);
          const final = yield* kept(client, checkout, "keep-final", "true");
          expect((yield* ended(client, final)).status.status).toBe("complete");
          const finalCard = yield* until(
            () => cardOf(door, final),
            (one) => (one?.mr ?? null) !== null,
          );
          const readOf = Effect.fn("test.readOf")(function* () {
            const read = yield* door.sharedBranches({ project }).pipe(Effect.orDie);
            return Arr.findFirst(read.branches, (one) => one.branch === SHARED).pipe(
              Option.getOrThrow,
            );
          });

          const unfiledCard = yield* until(
            () => cardOf(door, unfiled.runId),
            (one) => (one?.id ?? null) !== null,
          );
          const first = yield* until(readOf, (one) => one.tasks.length >= 3);
          expect(
            Arr.sort(
              first.tasks,
              Order.mapInput(Order.String, (one: { task: string }) => one.task),
            ),
          ).toEqual(
            Arr.sort(
              [
                { task: open.task, mr: mrUrl("7"), state: "open" as const },
                { task: merged.task, mr: mrUrl("8"), state: "merged" as const },
                { task: unfiledCard?.id ?? "", mr: mrUrl("9"), state: "open" as const },
              ],
              Order.mapInput(Order.String, (one: { task: string }) => one.task),
            ),
          );
          expect(first.final).toEqual({ task: finalCard?.id ?? "", mr: finalCard?.mr ?? "" });
          expect(first.behind?.count).toBe(0);
          expect(first.ready).toBe(false);

          const model = yield* forge.model().pipe(Effect.orDie);
          yield* forge
            .set({
              ...model,
              mrs: Arr.map(model.mrs, (one) =>
                one.iid === "7" ? { ...one, state: "merged" } : one,
              ),
            })
            .pipe(Effect.orDie);
          yield* door
            .runDetail({ runId: open.runId, tail: false, pages: 1, refreshMr: true })
            .pipe(Stream.runHead);
          const unfiledOpen = yield* until(
            readOf,
            (one) => Arr.filter(one.tasks, (task) => task.state === "open").length === 1,
          );
          expect(unfiledOpen.ready).toBe(false);

          const nine = yield* forge.model().pipe(Effect.orDie);
          yield* forge
            .set({
              ...nine,
              mrs: Arr.map(nine.mrs, (one) =>
                one.iid === "9" ? { ...one, state: "merged" } : one,
              ),
            })
            .pipe(Effect.orDie);
          yield* door
            .runDetail({ runId: unfiled.runId, tail: false, pages: 1, refreshMr: true })
            .pipe(Stream.runHead);
          const merged7 = yield* until(readOf, (one) =>
            Arr.every(one.tasks, (task) => task.state === "merged"),
          );
          expect(merged7.tasks).toHaveLength(3);
          expect(merged7.behind?.count).toBe(0);
          expect(merged7.ready).toBe(true);

          yield* moved(checkout);
          const behind = yield* readOf();
          expect(behind.behind?.count).toBe(1);
          expect(behind.ready).toBe(false);
        }).pipe(Effect.orDie),
      [],
    ));

  test("a Task queued onto a shared branch with no Project counts there with no merge request, and every Project sharing the branch in its repository reads it and the final merge request", () =>
    proves(
      "collie-shared-queued-",
      (world) =>
        Effect.gen(function* () {
          const { client, door, project, checkout } = yield* sharedShop(world, []);
          const also = yield* created(door, "Shop too", "github.com/cego/shop");
          expect(
            (yield* acted(
              door,
              { kind: "project_shared_branch", project: also, name: "Checkout", branch: SHARED },
              "share-again",
            ))?.state,
          ).toBe("applied");
          const queued =
            (yield* acted(
              door,
              { kind: "create_task", instruction: "aim at the shared branch", onto: SHARED },
              "task-queued",
            ))?.task ?? "";
          yield* door
            .start({
              project: checkout,
              id: "aims",
              request: "aim-1",
              input: { goal: "aim", onto: SHARED },
              task: queued,
            })
            .pipe(Effect.orDie);
          const final = yield* kept(client, checkout, "keep-final", "true");
          expect((yield* ended(client, final)).status.status).toBe("complete");
          const finalCard = yield* until(
            () => cardOf(door, final),
            (one) => (one?.mr ?? null) !== null,
          );
          for (const one of [project, also]) {
            const read = yield* until(
              () =>
                door.sharedBranches({ project: one }).pipe(
                  Effect.orDie,
                  Effect.map((got) =>
                    Arr.findFirst(got.branches, (branch) => branch.branch === SHARED).pipe(
                      Option.getOrThrow,
                    ),
                  ),
                ),
              (got) => got.tasks.length >= 1,
            );
            expect(read.tasks).toEqual([{ task: queued, mr: null, state: "none" }]);
            expect(read.behind?.count).toBe(0);
            expect(read.ready).toBe(false);
            expect(read.final).toEqual({ task: finalCard?.id ?? "", mr: finalCard?.mr ?? "" });
          }
        }).pipe(Effect.orDie),
      [],
    ));

  test("a shared-branch Run whose push origin refuses because its shared branch moved meanwhile parks with the forge's reason, says to start another rather than resume, and leaves origin's new head", () =>
    proves(
      "collie-shared-raced-",
      (world) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { client, checkout, origin } = yield* sharedShop(world, []);
          const racer = `${world.home}/racer`;
          const race = Arr.join(
            [
              `git clone -q -b ${SHARED} ${origin} ${racer}`,
              `git -C ${racer} -c user.name=Racer -c user.email=racer@example.com commit -q --allow-empty -m Race`,
              `git -C ${racer} push -q origin ${SHARED}`,
            ],
            " && ",
          );
          const checks = yield* encode([
            { name: "unit", executable: "sh", argv: ["-c", race], cwd: "worktree" },
          ]).pipe(Effect.orDie);
          yield* fs.writeFileString(`${checkout}/.collie/verify.json`, checks);
          yield* git(checkout, "commit", "-q", "-am", "Race the shared branch in the Check");
          yield* git(checkout, "push", "-q", "origin", "master", `master:${SHARED}`);
          yield* moved(checkout);

          const runId = yield* kept(client, checkout, "keep-raced");
          const view = yield* until(
            () => viewOf(client, runId),
            (one) =>
              one.parked !== null ||
              (one.status.status !== "pending" && one.status.status !== "suspended"),
          );

          expect(view.park?.kind).toBe("needs-you");
          expect(view.parked).toContain("fetch first");
          expect(view.parked).toContain(`stop ${runId} and start shared-branch again`);
          expect(view.parked).not.toContain("then resume");
          expect(yield* git(origin, "log", "-1", "--format=%s", SHARED)).toBe("Race");
        }).pipe(Effect.orDie),
      [],
    ));

  test("a shared-branch Run refused as a protected branch after origin's shared branch moved to a commit its merge already has parks with the forge's reason and says to resume", () =>
    proves(
      "collie-shared-caught-up-",
      (world) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { client, checkout, origin } = yield* sharedShop(world, []);
          const hook = `${world.home}/pre-receive`;
          yield* fs.writeFileString(hook, `#!/bin/sh\necho "${PROTECTED}" >&2\nexit 1\n`);
          yield* fs.chmod(hook, 0o755);
          const catchUp = Arr.join(
            [
              `git -C ${checkout} push -q origin master:${SHARED}`,
              `cp ${hook} ${origin}/hooks/pre-receive`,
            ],
            " && ",
          );
          const checks = yield* encode([
            { name: "unit", executable: "sh", argv: ["-c", catchUp], cwd: "worktree" },
          ]).pipe(Effect.orDie);
          yield* fs.writeFileString(`${checkout}/.collie/verify.json`, checks);
          yield* git(checkout, "commit", "-q", "-am", "Catch the shared branch up in the Check");
          yield* git(checkout, "push", "-q", "origin", "master", `master:${SHARED}`);
          yield* moved(checkout);

          const runId = yield* kept(client, checkout, "keep-caught-up");
          const view = yield* until(
            () => viewOf(client, runId),
            (one) =>
              one.parked !== null ||
              (one.status.status !== "pending" && one.status.status !== "suspended"),
          );

          expect(view.park?.kind).toBe("needs-you");
          expect(view.parked).toContain(PROTECTED);
          expect(view.parked).toContain(`then resume ${runId}`);
          expect(yield* git(origin, "log", "-1", "--format=%s", SHARED)).toBe("Move master on");
        }).pipe(Effect.orDie),
      [],
    ));

  test("revert-merge runs in the reverted merge request's Task and offers Merge, Follow up and Finish with Release and Stage refused", () =>
    proves(
      "collie-revert-merge-",
      (world) =>
        Effect.gen(function* () {
          const { client, door, project, checkout, forge } = yield* sharedShop(world, []);
          yield* git(checkout, "checkout", "-q", "-b", SHARED, "master");
          yield* git(checkout, "checkout", "-q", "-b", "feature/one", SHARED);
          const sourceHead = yield* commit(
            checkout,
            "reverted.txt",
            "one\n",
            "Add the reverted file",
          );
          yield* git(checkout, "checkout", "-q", SHARED);
          yield* git(checkout, "merge", "--no-ff", "--no-edit", "feature/one");
          const mergeSha = yield* git(checkout, "rev-parse", "HEAD");
          yield* git(checkout, "checkout", "-q", "-b", "feature/two", SHARED);
          yield* commit(checkout, "other.txt", "other\n", "Later change");
          yield* git(checkout, "checkout", "-q", SHARED);
          yield* git(checkout, "merge", "--no-ff", "--no-edit", "feature/two");
          yield* git(checkout, "push", "-q", "origin", SHARED);
          yield* git(checkout, "checkout", "-q", "master");
          const model = yield* forge.model();
          yield* forge.set({
            ...model,
            mrs: [
              {
                ...mrOf("7", SHARED, "merged"),
                title: "Add the reverted file",
                sourceBranch: "feature/one",
                head: sourceHead,
                mergedSha: mergeSha,
                mergedAt: "2026-12-14T00:00:00Z",
              },
            ],
          });

          const original = yield* filedRun(door, checkout, project, "carry-7", "carries", {
            mr: mrUrl("7"),
          });
          yield* until(
            () => client.run({ runId: original.runId }),
            (view) => view?.status.status === "complete",
          );
          const { runId } = yield* client.start({
            project: checkout,
            id: "revert-merge",
            request: "revert-7",
            input: { mr: mrUrl("7") },
            taskLabel: "Revert the merge",
          });
          const waiting = yield* until(
            () => client.run({ runId }),
            (view) =>
              view?.status.status === "complete" ||
              view?.status.status === "failed" ||
              (view?.waiting.length ?? 0) > 0,
          );
          expect(waiting?.status.status === "failed" ? waiting.status.reason : "").toBe("");
          const next = Option.getOrUndefined(
            Arr.findFirst(waiting?.waiting ?? [], (one) => one.name === "next"),
          );
          expect(Arr.map(next?.options ?? [], (one) => one.id)).toEqual(["Merge", "Finish"]);
          yield* client.answer({
            runId,
            decision: "next",
            request: "revert-7-finish",
            value: "Finish",
          });
          yield* until(
            () => client.run({ runId }),
            (view) => view?.status.status === "complete",
          );
          const openCard = yield* until(
            () => cardOf(door, runId),
            (card) => (card?.mr ?? null) !== null,
          );
          expect(openCard?.runs).toEqual(expect.arrayContaining([original.runId, runId]));
          const offered = yield* until(
            () => shipping(client, runId),
            (seen) => seen.merge === true,
          );
          expect(offered).toEqual({
            release: false,
            merge: true,
            stage: false,
            "follow-up": true,
          });

          const opened = Arr.filter((yield* forge.model()).mrs, (one) => one.iid !== "7");
          expect(opened).toHaveLength(1);
          expect(opened[0]?.title).toBe("Revert #7: Add the reverted file");
          expect(opened[0]?.targetBranch).toBe(SHARED);
        }).pipe(Effect.orDie),
      [],
    ));

  test("shared-branch and revert-merge proceed when all approved Checks are left to CI", () =>
    proves(
      "collie-ci-only-workflows-",
      (world) =>
        Effect.gen(function* () {
          const { client, checkout, origin, forge } = yield* sharedShop(world, [], CI_ONLY);
          yield* git(checkout, "checkout", "-q", "-b", SHARED, "master");
          yield* git(checkout, "checkout", "-q", "-b", "feature/one", SHARED);
          const sourceHead = yield* commit(
            checkout,
            "reverted.txt",
            "one\n",
            "Add the reverted file",
          );
          yield* git(checkout, "checkout", "-q", SHARED);
          yield* git(checkout, "merge", "--no-ff", "--no-edit", "feature/one");
          const mergeSha = yield* git(checkout, "rev-parse", "HEAD");
          yield* git(checkout, "push", "-q", "origin", SHARED);
          yield* git(checkout, "checkout", "-q", "master");
          yield* commit(checkout, "master-ahead.txt", "ahead\n", "Move master ahead");
          yield* git(checkout, "push", "-q", "origin", "master");

          const merged = yield* client.start({
            project: checkout,
            id: "shared-branch",
            request: "ci-only-shared-branch",
            input: { shared: SHARED },
          });
          const mergedView = yield* until(
            () => client.run({ runId: merged.runId }),
            (view) => view?.status.status === "complete" || view?.status.status === "failed",
          );
          expect(mergedView?.status.status === "failed" ? mergedView.status.reason : "").toBe("");
          expect(yield* git(origin, "log", "-1", "--format=%s", SHARED)).toContain("Merge");

          const model = yield* forge.model();
          yield* forge.set({
            ...model,
            mrs: [
              {
                ...mrOf("7", SHARED, "merged"),
                title: "Add the reverted file",
                sourceBranch: "feature/one",
                head: sourceHead,
                mergedSha: mergeSha,
                mergedAt: "2026-12-14T00:00:00Z",
              },
            ],
          });
          const reverted = yield* client.start({
            project: checkout,
            id: "revert-merge",
            request: "ci-only-revert-7",
            input: { mr: mrUrl("7") },
          });
          const waiting = yield* until(
            () => client.run({ runId: reverted.runId }),
            (view) =>
              view?.status.status === "complete" ||
              view?.status.status === "failed" ||
              (view?.waiting.length ?? 0) > 0,
          );
          expect(waiting?.status.status === "failed" ? waiting.status.reason : "").toBe("");
          yield* client.answer({
            runId: reverted.runId,
            decision: "next",
            request: "ci-only-revert-7-finish",
            value: "Finish",
          });
          const done = yield* until(
            () => client.run({ runId: reverted.runId }),
            (view) => view?.status.status === "complete" || view?.status.status === "failed",
          );
          expect(done?.status.status).toBe("complete");
          const opened = Arr.filter((yield* forge.model()).mrs, (one) => one.iid !== "7");
          expect(opened).toHaveLength(1);
          expect(opened[0]?.title).toBe("Revert #7: Add the reverted file");
        }).pipe(Effect.orDie),
      [],
    ));
};
