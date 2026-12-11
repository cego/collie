import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Schema } from "effect";
import { readAudit } from "../src/audit";
import { writeConfigValue } from "../src/config";
import { connect, frontDoor, socketOf } from "../src/host";
import { registerAgent } from "../src/registry";
import { exec } from "./support/command";
import { memoryRecords } from "./support/effect";
import { recordsAt } from "./support/records";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const REMOTE = "https://github.com/cego/shop.git";
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const git = Effect.fn("test.git")(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const ran = yield* exec(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    {
      cwd,
    },
  );
  if (ran.exitCode !== 0) {
    return yield* Effect.die(new Error(`git ${Arr.join(args, " ")} failed: ${ran.stderr}`));
  }
  return Str.trim(ran.stdout);
});

const commit = Effect.fn("test.commit")(function* (
  cwd: string,
  file: string,
  text: string,
  subject: string,
) {
  yield* (yield* FileSystem.FileSystem).writeFileString(`${cwd}/${file}`, text);
  yield* git(cwd, "add", file);
  yield* git(cwd, "commit", "-q", "-m", subject);
  return yield* git(cwd, "rev-parse", "HEAD");
});

// WARNING: the checkout's origin names github.com/cego/shop, and insteadOf sends its fetches and pushes to a bare repository here.
const shop = Effect.fn("test.shop")(function* (world: World) {
  const fs = yield* FileSystem.FileSystem;
  const root = `${world.home}/work`;
  const origin = `${world.home}/origin.git`;
  const checkout = `${root}/cego/shop`;
  const upstream = `${world.home}/upstream`;
  yield* writeConfigValue(world.config, "projects.root", root);
  yield* fs.makeDirectory(origin, { recursive: true });
  yield* git(origin, "init", "-q", "--bare", "-b", "master");
  yield* fs.makeDirectory(checkout, { recursive: true });
  yield* git(checkout, "init", "-q", "-b", "master");
  yield* git(checkout, "remote", "add", "origin", REMOTE);
  yield* git(checkout, "config", `url.${origin}.insteadOf`, REMOTE);
  yield* commit(checkout, "app.txt", "shop\n", "Start the shop");
  yield* git(checkout, "push", "-q", "origin", "master");
  yield* git(world.home, "clone", "-q", origin, upstream);
  return { checkout, origin, upstream };
});

const originHead = (origin: string, branch: string) =>
  Effect.map(git(origin, "rev-parse", `refs/heads/${branch}`), Str.trim);

type Door = Effect.Success<ReturnType<typeof frontDoor>>;
const doorAs = Effect.fn("test.doorAs")(function* (
  world: World,
  declaration?: Parameters<Door["declare"]>[0],
) {
  yield* collie(world, ["board"]);
  const door = yield* frontDoor(socketOf(world.state));
  if (declaration !== undefined) {
    yield* door.declare(declaration).pipe(Effect.orDie);
  }
  return door;
});
const acted = (door: Door, action: Schema.Json, request: string) =>
  door.act({ actions: [action], request }).pipe(
    Effect.map(([one]) => one),
    Effect.orDie,
  );
const created = Effect.fn("test.created")(function* (
  door: Door,
  name: string,
  repository?: string,
) {
  const made = yield* acted(
    door,
    repository === undefined
      ? { kind: "project_create", name }
      : { kind: "project_create", name, repository },
    `create-${name}`,
  );
  expect(made?.state).toBe("applied");
  return made?.project ?? "";
});
const recordOf = (world: World, id: string) =>
  Effect.map(
    Effect.flatMap(connect(world.state), (client) => client.projects()).pipe(Effect.orDie),
    (all) => Option.getOrUndefined(Arr.findFirst(all, (one) => one.id === id)),
  );
const sharers = (world: World) =>
  Effect.map(readAudit(world.state).pipe(Effect.provide(memoryRecords)), (audit) =>
    Arr.map(
      Arr.filter(audit, (line) => line.operation === "project_shared_branch"),
      (line) => line.actor.origin,
    ),
  );

test("a shared branch named on a Project with a repository is pushed at the default branch's head and recorded under its Actor", () =>
  proves(
    "collie-shared-branch-create-",
    (world) =>
      Effect.gen(function* () {
        const { origin } = yield* shop(world);
        const desktop = yield* doorAs(world, { frontDoor: "desktop", from: { client: "mk-pc" } });
        expect(yield* desktop.capabilities()).toMatchObject({ sharedBranches: true });
        const project = yield* created(desktop, "Shop", "github.com/cego/shop");

        const made = yield* acted(
          desktop,
          { kind: "project_shared_branch", project, name: "Checkout v2" },
          "share-1",
        );
        expect(made).toMatchObject({ state: "applied", project });
        expect(made?.note).toContain("feature/checkout-v2");
        expect(yield* originHead(origin, "feature/checkout-v2")).toBe(
          yield* originHead(origin, "master"),
        );

        expect((yield* recordOf(world, project))?.shared_branches).toEqual([
          {
            name: "Checkout v2",
            branch: "feature/checkout-v2",
            created_at: expect.any(String),
            by: "human:share-1:0",
          },
        ]);
        expect(yield* sharers(world)).toEqual(["desktop"]);
      }),
    [],
  ));

test("a branch origin already has is adopted where it stands, a used name or branch is refused, and a Project with no repository is told to set one", () =>
  proves(
    "collie-shared-branch-adopt-",
    (world) =>
      Effect.gen(function* () {
        const { origin, upstream } = yield* shop(world);
        yield* git(upstream, "checkout", "-q", "-b", "feature/payments");
        const own = yield* commit(upstream, "pay.txt", "pay\n", "Start payments");
        yield* git(upstream, "push", "-q", "origin", "feature/payments");
        const door = yield* doorAs(world);
        const project = yield* created(door, "Shop", "github.com/cego/shop");

        const adopted = yield* acted(
          door,
          { kind: "project_shared_branch", project, name: "Payments" },
          "adopt",
        );
        expect(adopted?.state).toBe("applied");
        expect(adopted?.note).toContain("adopted");
        expect(yield* originHead(origin, "feature/payments")).toBe(own);
        expect(
          Arr.map((yield* recordOf(world, project))?.shared_branches ?? [], (one) => one.branch),
        ).toEqual(["feature/payments"]);

        const sameName = yield* acted(
          door,
          { kind: "project_shared_branch", project, name: "Payments", branch: "feature/other" },
          "same-name",
        );
        expect(sameName?.state).toBe("failed");
        expect(sameName?.note).toContain('already has a shared branch named "Payments"');
        const sameBranch = yield* acted(
          door,
          { kind: "project_shared_branch", project, name: "Billing", branch: "feature/payments" },
          "same-branch",
        );
        expect(sameBranch?.state).toBe("failed");
        expect(sameBranch?.note).toContain("already shares feature/payments");
        expect(yield* git(origin, "branch", "--list", "feature/other")).toBe("");

        const bare = yield* created(door, "Bare");
        const unset = yield* acted(
          door,
          { kind: "project_shared_branch", project: bare, name: "Payments" },
          "no-repository",
        );
        expect(unset?.state).toBe("failed");
        expect(unset?.note).toContain("names no repository");
        expect(unset?.note).toContain("collie project repository");
        expect((yield* recordOf(world, bare))?.shared_branches).toBeUndefined();
      }),
    [],
  ));

const snapshot = Effect.fn("test.snapshot")(function* (checkout: string) {
  const fs = yield* FileSystem.FileSystem;
  const files = Arr.sort(yield* fs.readDirectory(checkout, { recursive: true }), Str.Order);
  return {
    head: yield* fs.readFile(`${checkout}/.git/HEAD`),
    index: yield* fs.readFile(`${checkout}/.git/index`),
    tree: yield* Effect.forEach(
      Arr.filter(files, (one) => !Str.startsWith(".git")(one)),
      (one) =>
        Effect.map(
          fs.readFile(`${checkout}/${one}`).pipe(Effect.orElseSucceed(() => null)),
          (bytes) => [one, bytes] as const,
        ),
    ),
  };
});

test("a shared branch reads how far it is behind the default branch and whether merging it in conflicts, touching no checkout", () =>
  proves(
    "collie-shared-branch-read-",
    (world) =>
      Effect.gen(function* () {
        const { checkout, upstream } = yield* shop(world);
        const door = yield* doorAs(world);
        const project = yield* created(door, "Shop", "github.com/cego/shop");
        for (const name of ["Checkout v2", "Search"]) {
          expect(
            (yield* acted(door, { kind: "project_shared_branch", project, name }, `share-${name}`))
              ?.state,
          ).toBe("applied");
        }
        yield* git(upstream, "fetch", "-q", "origin");
        yield* git(upstream, "checkout", "-q", "-b", "checkout", "origin/feature/checkout-v2");
        yield* commit(upstream, "app.txt", "shop with a new checkout\n", "Rework the checkout");
        yield* git(upstream, "push", "-q", "origin", "HEAD:feature/checkout-v2");
        yield* git(upstream, "checkout", "-q", "-b", "search", "origin/feature/search");
        yield* commit(upstream, "search.txt", "search\n", "Add search");
        yield* git(upstream, "push", "-q", "origin", "HEAD:feature/search");
        yield* git(upstream, "checkout", "-q", "master");
        yield* commit(upstream, "README.md", "the shop\n", "Describe the shop");
        yield* commit(upstream, "app.txt", "shop, renamed\n", "Rename the shop");
        yield* git(upstream, "push", "-q", "origin", "master");
        const before = yield* snapshot(checkout);

        const read = yield* door.sharedBranches({ project }).pipe(Effect.orDie);
        const byName = (name: string) =>
          Option.getOrUndefined(Arr.findFirst(read.branches, (one) => one.name === name));
        const checkoutV2 = byName("Checkout v2");
        expect(checkoutV2).toMatchObject({
          branch: "feature/checkout-v2",
          target: "master",
          trial: { state: "conflicts", files: ["app.txt"] },
        });
        expect(checkoutV2?.behind?.count).toBe(2);
        expect(Arr.map(checkoutV2?.behind?.commits ?? [], (one) => one.subject)).toEqual([
          "Rename the shop",
          "Describe the shop",
        ]);
        expect(byName("Search")).toMatchObject({
          branch: "feature/search",
          behind: { count: 2 },
          trial: { state: "clean" },
        });
        expect(yield* snapshot(checkout)).toEqual(before);
      }),
    [],
  ));

test("the CLI, an agent's collie_do and Desktop's act give the same answer, and the CLI reads the RPC's payload", () =>
  proves(
    "collie-shared-branch-doors-",
    (world) =>
      Effect.gen(function* () {
        const { origin } = yield* shop(world);
        const desktop = yield* doorAs(world, { frontDoor: "desktop" });
        const project = yield* created(desktop, "Shop", "github.com/cego/shop");
        const bare = yield* created(desktop, "Bare");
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
        const asAgent = (action: Schema.Json) =>
          Effect.flatMap(encode({ actions: [action] }), (input) =>
            collie(world, ["tools", "call", "collie_do", "--input", input], {
              COLLIE_RUN: "run-agent",
              COLLIE_AGENT: "builder",
            }),
          );
        const asCli = (name: string, request: string, at = project) =>
          collie(world, ["project", "shared-branch", at, name, "--request-id", request]);

        const refusals = {
          desktop: (yield* acted(
            desktop,
            { kind: "project_shared_branch", project: bare, name: "Search" },
            "bare-desktop",
          ))?.note,
          cli: (yield* asCli("Search", "bare-cli", bare)).envelope.error?.message,
          agent: (yield* asAgent({ kind: "project_shared_branch", project: bare, name: "Search" }))
            .envelope.data,
        };
        expect(refusals.desktop).toContain("names no repository");
        expect(refusals.cli).toBe(refusals.desktop);
        expect(refusals.agent).toMatchObject({
          text: expect.stringContaining(refusals.desktop ?? ""),
        });

        const byDesktop = yield* acted(
          desktop,
          { kind: "project_shared_branch", project, name: "Checkout v2" },
          "share-desktop",
        );
        const byCli = yield* Effect.flatMap(asCli("Search", "share-cli"), (ran) =>
          Schema.decodeUnknownEffect(Schema.Struct({ note: Schema.String }))(ran.envelope.data),
        );
        const byAgent = yield* asAgent({ kind: "project_shared_branch", project, name: "Billing" });
        expect(byDesktop?.note).toBe(
          Str.replace("feature/search", "feature/checkout-v2")(byCli.note),
        );
        expect(byAgent.envelope.data).toMatchObject({
          text: expect.stringContaining(
            Str.replace("feature/checkout-v2", "feature/billing")(byDesktop?.note ?? ""),
          ),
        });
        const head = yield* originHead(origin, "master");
        for (const branch of ["feature/checkout-v2", "feature/search", "feature/billing"]) {
          expect(yield* originHead(origin, branch)).toBe(head);
        }
        expect([...(yield* sharers(world))].sort()).toEqual(["agent", "cli", "desktop"]);

        const listed = yield* collie(world, ["project", "shared-branches", project]);
        expect(listed.envelope.ok).toBe(true);
        expect(listed.envelope.data).toEqual(
          yield* desktop.sharedBranches({ project }).pipe(Effect.orDie),
        );
      }),
    [],
  ));
