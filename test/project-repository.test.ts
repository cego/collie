import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { ConfigProvider, Effect, FileSystem, Schema } from "effect";
import { http } from "msw";
import { setupServer } from "msw/node";
import { readAudit } from "../src/audit";
import { BoardMessage } from "../src/board-model";
import { writeConfigValue } from "../src/config";
import { frontDoor, socketOf } from "../src/host";
import { registerRunExecutors } from "../src/operations";
import { Wired } from "../src/publication";
import { exec } from "./support/command";
import { memoryRecords, runEffect } from "./support/effect";
import { answerLinear, standIn } from "./support/linear-standin";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";
type Door = Effect.Success<ReturnType<typeof frontDoor>>;
const hostOf = (world: World) =>
  Effect.andThen(collie(world, ["board"]), frontDoor(socketOf(world.state)));
const boardMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardMessage));
const projectsOn = (door: Door) =>
  door.boardFresh().pipe(
    Effect.flatMap((first) =>
      Option.match(Schema.decodeUnknownOption(Wired)(first), {
        onNone: () => Effect.succeed(first),
        onSome: (wired) => boardMessage(wired.wire),
      }),
    ),
    Effect.flatMap((first) =>
      first._tag === "Snapshot"
        ? Effect.succeed(first.projects ?? [])
        : Effect.die(new Error("the host sent no board")),
    ),
  );
const viewOf = (door: Door, id: string) =>
  Effect.map(projectsOn(door), (projects) =>
    Option.getOrNull(Arr.findFirst(projects, (one) => one.id === id)),
  );
const acted = (door: Door, action: Schema.Json, request: string) =>
  door.act({ actions: [action], request }).pipe(
    Effect.map(([one]) => one),
    Effect.orDie,
  );
const checkout = Effect.fn("test.checkout")(function* (dir: string, origin: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
  yield* exec(["git", "init", "-q"], { cwd: dir });
  yield* exec(["git", "remote", "add", "origin", origin], { cwd: dir });
  return dir;
});

test("a repository given as an HTTPS or SSH remote, host/path or a checkout is the same lower-case identity, and one on no known forge is refused", () =>
  proves(
    "collie-project-repository-forms-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const infra = yield* checkout(
          `${world.home}/work/infra`,
          "ssh://git@gitlab.example.com:2222/Platform/Infra.git",
        );
        const given = [
          ["Collie", "https://GitHub.com/Cego/Collie.git", "github.com/cego/collie", "github"],
          [
            "SSH",
            "ssh://git@gitlab.example.com:2222/Group/SSH.git",
            "gitlab.example.com/group/ssh",
            "gitlab",
          ],
          ["App", "git@gitlab.example.com:Group/App.git", "gitlab.example.com/group/app", "gitlab"],
          ["Herdr", "github.com/Cego/herdr", "github.com/cego/herdr", "github"],
          ["Infra", infra, "gitlab.example.com/platform/infra", "gitlab"],
        ] as const;
        for (const [name, repository, identity, forge] of given) {
          const made = yield* acted(
            door,
            { kind: "project_create", name, repository },
            `create-${name}`,
          );
          expect(made?.state).toBe("applied");
          expect(yield* viewOf(door, made?.project ?? "")).toMatchObject({
            name,
            repository: identity,
            forge,
          });
        }
        const refused = yield* acted(
          door,
          {
            kind: "project_create",
            name: "Elsewhere",
            repository: "https://bitbucket.org/acme/app",
          },
          "create-elsewhere",
        );
        expect(refused?.state).toBe("failed");
        expect(refused?.note).toContain("bitbucket.org is neither GitHub nor GitLab");
        expect(Arr.map(yield* projectsOn(door), (one) => one.name)).not.toContain("Elsewhere");
      }),
    [],
  ));

test("a Project is given a repository, changed to another and cleared, and the audit names who did each", () =>
  proves(
    "collie-project-set-repository-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const desktop = yield* frontDoor(socketOf(world.state));
        yield* desktop.declare({ frontDoor: "desktop", from: { client: "mk-pc" } });
        const chat = yield* frontDoor(socketOf(world.state));
        yield* chat.declare({ frontDoor: "chat" });
        const payments =
          (yield* acted(door, { kind: "project_create", name: "Payments" }, "create"))?.project ??
          "";
        expect((yield* viewOf(door, payments))?.repository).toBeUndefined();

        const set = yield* acted(
          desktop,
          {
            kind: "project_set_repository",
            project: payments,
            repository: "github.com/cego/payments",
          },
          "set-1",
        );
        expect(set?.state).toBe("applied");
        expect(yield* viewOf(door, payments)).toMatchObject({
          repository: "github.com/cego/payments",
          forge: "github",
        });
        yield* acted(
          chat,
          {
            kind: "project_set_repository",
            project: payments,
            repository: "https://gitlab.example.com:8443/cego/payments.git",
          },
          "set-2",
        );
        expect(yield* viewOf(door, payments)).toMatchObject({
          repository: "gitlab.example.com/cego/payments",
          forge: "gitlab",
        });
        const cleared = yield* acted(
          door,
          { kind: "project_set_repository", project: payments, repository: null },
          "set-3",
        );
        expect(cleared?.state).toBe("applied");
        const view = yield* viewOf(door, payments);
        expect(view?.repository).toBeUndefined();
        expect(view?.forge).toBeUndefined();

        const missing = yield* acted(
          door,
          { kind: "project_set_repository", project: "project-nowhere", repository: null },
          "set-4",
        );
        expect(missing?.state).toBe("failed");

        const audit = yield* readAudit(world.state).pipe(Effect.provide(memoryRecords));
        const setters = Arr.filter(audit, (line) => line.operation === "project_set_repository");
        expect(Arr.map(setters, (line) => line.actor.origin)).toEqual(["desktop", "chat", "cli"]);
        expect(setters[0]?.actor.from).toMatchObject({ client: "mk-pc" });
      }),
    [],
  ));

test("Project actions refuse URL credentials, queries and fragments without recording or echoing them", () =>
  proves(
    "collie-project-repository-credentials-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const named = yield* acted(door, { kind: "project_create", name: "Payments" }, "create");
        const refused = [];
        for (const [label, repository] of [
          ["credentials", "https://forge-user:rosebud42@github.com/cego/payments.git"],
          ["query", "https://github.com/cego/payments.git?token=bluebird31"],
          ["fragment", "ssh://git@gitlab.example.com/cego/payments.git#goldfinch12"],
        ] as const) {
          refused.push(
            yield* acted(
              door,
              { kind: "project_create", name: label, repository },
              `create-${label}`,
            ),
            yield* acted(
              door,
              { kind: "project_set_repository", project: named?.project ?? "", repository },
              `set-${label}`,
            ),
          );
        }
        const audit = yield* readAudit(world.state).pipe(Effect.provide(memoryRecords));
        const recorded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          audit,
          refused,
        }).pipe(Effect.orDie);
        expect(recorded).not.toContain("rosebud42");
        expect(recorded).not.toContain("bluebird31");
        expect(recorded).not.toContain("goldfinch12");
        expect(Arr.map(refused, (answer) => answer?.state)).toEqual([
          "failed",
          "failed",
          "failed",
          "failed",
          "failed",
          "failed",
        ]);
        expect(Arr.map(yield* projectsOn(door), (one) => one.name)).toEqual(["Payments"]);
        expect((yield* viewOf(door, named?.project ?? ""))?.repository).toBeUndefined();
      }),
    [],
  ));

test("Project actions replay their answers after a checkout loses its origin", () =>
  proves(
    "collie-project-repository-retry-",
    (world) =>
      Effect.gen(function* () {
        const door = yield* hostOf(world);
        const repository = yield* checkout(`${world.home}/work/app`, "https://github.com/cego/app");
        const create = { kind: "project_create", name: "Payments", repository };
        const created = yield* acted(door, create, "create");
        expect(created?.state).toBe("applied");
        const set = { kind: "project_set_repository", project: created?.project ?? "", repository };
        const changed = yield* acted(door, set, "set");
        expect(changed?.state).toBe("applied");
        yield* exec(["git", "remote", "remove", "origin"], { cwd: repository });
        expect(yield* acted(door, create, "create")).toEqual(created);
        expect(yield* acted(door, set, "set")).toEqual(changed);
        const reuse = yield* acted(door, { ...set, repository: null }, "set");
        expect(reuse).toMatchObject({
          state: "failed",
          note: expect.stringContaining("already asked"),
        });
        expect((yield* viewOf(door, set.project))?.repository).toBe("github.com/cego/app");
      }),
    [],
  ));

test("a Project created with a Linear project is linked in the same operation, and an unknown one creates nothing", () =>
  runEffect(
    Effect.gen(function* () {
      const rig = yield* Rig.scoped();
      const host = watching(rig);
      yield* rig.startCore();
      yield* registerRunExecutors();
      const linear = standIn();
      const url = "https://linear.standin/graphql";
      const network = setupServer(http.post(url, ({ request }) => answerLinear(linear)(request)));
      yield* Effect.acquireRelease(
        Effect.sync(() => network.listen({ onUnhandledRequest: "error" })),
        () => Effect.sync(() => network.close()),
      );
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(`${rig.stateDir}/installation`, "test-install\n");
      yield* fs.makeDirectory(`${rig.root}/.config/linear`, { recursive: true });
      yield* fs.writeFileString(
        `${rig.root}/.config/linear/env`,
        `LINEAR_API_KEY=${linear.key}\nLINEAR_API_URL=${url}\n`,
      );
      const forge = yield* host.gitlab({ installed: true, loggedIn: [], login: "mk", mrs: [] });
      yield* host
        .session(
          forge,
          Effect.gen(function* () {
            const door = yield* host.door;
            const create = {
              kind: "project_create",
              name: "Payments",
              linear: "https://linear.app/cego/project/payments-v2-3f2a1b9c8d7e",
              repository: "github.com/cego/payments",
            };
            const made = yield* acted(door, create, "create-1");
            expect(made?.state).toBe("applied");
            expect(yield* viewOf(door, made?.project ?? "")).toMatchObject({
              name: "Payments",
              linear: { name: "Payments v2" },
              repository: "github.com/cego/payments",
            });

            const unknown = yield* acted(
              door,
              {
                kind: "project_create",
                name: "Ghost",
                linear: "https://linear.app/cego/project/ghost-000000000000",
              },
              "create-2",
            );
            expect(unknown?.state).toBe("failed");
            expect(unknown?.note).toContain("nothing was created");
            yield* fs.remove(`${rig.root}/.config/linear/env`);
            expect(yield* acted(door, create, "create-1")).toEqual(made);
            expect(Arr.map(yield* projectsOn(door), (one) => one.name)).toEqual(["Payments"]);
          }),
        )
        .pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(host.env().raw))));
    }),
  ));

test("the repositories under the Projects root are listed with their forge and the Project naming each, and one outside it is not", () =>
  proves(
    "collie-project-repositories-",
    (world) =>
      Effect.gen(function* () {
        const root = `${world.home}/work`;
        yield* writeConfigValue(world.config, "projects.root", root);
        const collieAt = yield* checkout(
          `${root}/cego/collie`,
          "https://github.com/Cego/Collie.git",
        );
        const appAt = yield* checkout(
          `${root}/group/deep/app`,
          "ssh://git@gitlab.example.com:2222/group/app.git",
        );
        yield* checkout(`${world.state}/../outside/herdr`, "https://github.com/cego/herdr.git");
        const door = yield* hostOf(world);
        const named = (yield* acted(
          door,
          { kind: "project_create", name: "Collie", repository: collieAt },
          "create-collie",
        ))?.project;
        expect(yield* door.projectRepositories()).toEqual([
          {
            path: collieAt,
            repository: "github.com/cego/collie",
            forge: "github",
            project: { id: named ?? "", name: "Collie" },
          },
          { path: appAt, repository: "gitlab.example.com/group/app", forge: "gitlab" },
        ]);
      }),
    [],
  ));

test("the CLI creates a Project with a repository, clears it, and lists the repositories the host reads", () =>
  proves(
    "collie-project-repository-cli-",
    (world) =>
      Effect.gen(function* () {
        const root = `${world.home}/work`;
        yield* writeConfigValue(world.config, "projects.root", root);
        const collieAt = yield* checkout(`${root}/collie`, "git@github.com:cego/collie.git");
        const created = yield* collie(
          world,
          [
            "project",
            "create",
            "--name",
            "Collie",
            "--repository",
            "collie",
            "--request-id",
            "create",
          ],
          { COLLIE_CWD: root },
        );
        expect(created.envelope.ok).toBe(true);
        const { project: id } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ project: Schema.String }),
        )(created.envelope.data).pipe(Effect.orDie);
        const door = yield* frontDoor(socketOf(world.state));
        expect(yield* viewOf(door, id)).toMatchObject({
          repository: "github.com/cego/collie",
          forge: "github",
        });
        const fromAnotherDirectory = yield* collie(
          world,
          [
            "project",
            "create",
            "--name",
            "Collie",
            "--repository",
            "collie",
            "--request-id",
            "create",
          ],
          { COLLIE_CWD: world.home },
        );
        expect(fromAnotherDirectory.envelope.error?.code).toBe("invalid_input");
        for (const change of [
          ["--repository", "github.com/cego/herdr"],
          ["--repository", "collie", "--linear", "other-linear-project"],
        ]) {
          const reused = yield* collie(
            world,
            ["project", "create", "--name", "Collie", "--request-id", "create", ...change],
            { COLLIE_CWD: root },
          );
          expect(reused.envelope.error?.code).toBe("invalid_input");
        }
        const listed = yield* collie(world, ["project", "repositories"]);
        expect(listed.envelope.data).toEqual({ repositories: yield* door.projectRepositories() });
        expect(listed.envelope.data).toEqual({
          repositories: [
            {
              path: collieAt,
              repository: "github.com/cego/collie",
              forge: "github",
              project: { id, name: "Collie" },
            },
          ],
        });
        const cleared = yield* collie(world, ["project", "repository", "--project", id, "--clear"]);
        expect(cleared.envelope.ok).toBe(true);
        expect((yield* viewOf(door, id))?.repository).toBeUndefined();
        const set = yield* collie(world, [
          "project",
          "repository",
          "--project",
          id,
          "--request-id",
          "set",
          "https://gitlab.example.com/cego/collie",
        ]);
        expect(set.envelope.ok).toBe(true);
        for (const change of [["github.com/cego/herdr"], ["--clear"]]) {
          const reused = yield* collie(world, [
            "project",
            "repository",
            "--project",
            id,
            "--request-id",
            "set",
            ...change,
          ]);
          expect(reused.envelope.error?.code).toBe("invalid_input");
        }
        expect((yield* viewOf(door, id))?.forge).toBe("gitlab");
      }),
    [],
  ));

test("the CLI replays Project repository remotes across directories despite a matching checkout", () =>
  proves(
    "collie-project-repository-url-replay-",
    (world) =>
      Effect.gen(function* () {
        const create = [
          "project",
          "create",
          "--name",
          "Collie",
          "--repository",
          "https://github.com/cego/collie.git",
          "--request-id",
          "create",
        ];
        const created = yield* collie(world, create);
        expect(created.envelope.ok).toBe(true);
        const { project: id } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ project: Schema.String }),
        )(created.envelope.data).pipe(Effect.orDie);
        const remote = "git@gitlab.example.com:cego/collie.git";
        yield* checkout(`${world.project}/${remote}`, "https://github.com/group/local");
        const set = ["project", "repository", "--project", id, remote, "--request-id", "set"];
        const changed = yield* collie(world, set);
        expect(changed.envelope.ok).toBe(true);
        const elsewhere = { COLLIE_CWD: world.home };
        const createAgain = yield* collie(world, create, elsewhere);
        const setAgain = yield* collie(world, set, elsewhere);
        expect([createAgain.envelope, setAgain.envelope]).toEqual([
          created.envelope,
          changed.envelope,
        ]);
        const door = yield* frontDoor(socketOf(world.state));
        expect(yield* projectsOn(door)).toMatchObject([
          { id, repository: "gitlab.example.com/cego/collie", forge: "gitlab" },
        ]);
      }),
    [],
  ));

test("the CLI follows a symlink before resolving its parent in a home-relative checkout", () =>
  proves(
    "collie-project-repository-home-checkout-",
    (world) =>
      Effect.gen(function* () {
        const homeCheckout = yield* checkout(
          `${world.home}/work/app`,
          "https://github.com/group/lexical",
        );
        yield* checkout(`${world.project}/app`, "https://gitlab.example.com/group/actual");
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(`${world.project}/child`);
        yield* fs.symlink(`${world.project}/child`, `${world.home}/work/alias`);
        const repository = "~/work/alias/../app";
        const create = (name: string, given: string) =>
          Effect.flatMap(
            collie(world, ["project", "create", "--name", name, "--repository", given]),
            (created) =>
              Schema.decodeUnknownEffect(Schema.Struct({ project: Schema.String }))(
                created.envelope.data,
              ).pipe(Effect.orDie),
          );
        const { project: first } = yield* create("Home", repository);
        const { project: second } = yield* create("Other", homeCheckout);
        const changed = yield* collie(world, [
          "project",
          "repository",
          "--project",
          second,
          repository,
        ]);
        expect(changed.envelope.ok).toBe(true);
        const door = yield* frontDoor(socketOf(world.state));
        const made = yield* viewOf(door, first);
        const set = yield* viewOf(door, second);
        expect([made?.repository, set?.repository]).toEqual([
          "gitlab.example.com/group/actual",
          "gitlab.example.com/group/actual",
        ]);
      }),
    [],
  ));

test("the CLI keeps distinct checkout directories in Project receipts after both checkouts move", () =>
  proves(
    "collie-project-repository-colon-checkout-",
    (world) =>
      Effect.gen(function* () {
        const repository = "github.com:local-checkout";
        const given = `./${repository}`;
        const fs = yield* FileSystem.FileSystem;
        const alias = `${world.project}/alias`;
        const child = `${world.home}/child`;
        const here = { COLLIE_CWD: `${alias}/..` };
        const elsewhere = { COLLIE_CWD: world.project };
        yield* fs.makeDirectory(child);
        yield* fs.symlink(child, alias);
        yield* checkout(`${world.home}/${repository}`, "https://gitlab.example.com/group/actual");
        yield* checkout(`${world.project}/${repository}`, "https://github.com/group/second");
        const create = [
          "project",
          "create",
          "--name",
          "Collie",
          "--repository",
          given,
          "--request-id",
          "create",
        ];
        const created = yield* collie(world, create, here);
        const { project: id } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ project: Schema.String }),
        )(created.envelope.data).pipe(Effect.orDie);
        const door = yield* frontDoor(socketOf(world.state));
        const first = yield* viewOf(door, id);
        const set = ["project", "repository", "--project", id, given, "--request-id", "set"];
        const changed = yield* collie(world, set, elsewhere);
        expect(changed.envelope.ok).toBe(true);
        const second = yield* viewOf(door, id);
        const createFromElsewhere = yield* collie(world, create, elsewhere);
        const setFromHere = yield* collie(world, set, here);
        expect(createFromElsewhere.envelope.error?.code).toBe("invalid_input");
        expect(setFromHere.envelope.error?.code).toBe("invalid_input");
        expect([first?.repository, second?.repository]).toEqual([
          "gitlab.example.com/group/actual",
          "github.com/group/second",
        ]);
        yield* fs.rename(`${world.project}/${repository}`, `${world.project}/moved`);
        yield* fs.rename(`${world.home}/${repository}`, `${world.home}/moved`);
        yield* fs.rename(alias, `${world.project}/moved-alias`);
        const createAgain = yield* collie(world, create, here);
        const setAgain = yield* collie(world, set, elsewhere);
        expect([createAgain.envelope, setAgain.envelope]).toEqual([
          created.envelope,
          changed.envelope,
        ]);
        expect(yield* projectsOn(door)).toMatchObject([
          { id, repository: "github.com/group/second", forge: "github" },
        ]);
      }),
    [],
  ));
