import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { Database } from "bun:sqlite";
import { connect, frontDoor, socketOf } from "../src/host";
import { root, until } from "./support/host";
import type { TaskChangesRead } from "../src/task-context-model";
import { FakeBin } from "./support/bin";
import { exec } from "./support/command";
import { suiteEnv } from "./support/effect";
import { forgeOnPath, serveForges, PROJECT, FORGE_HOST } from "./support/forge";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const onTask = (world: World, onPush = "exit 0") =>
  Effect.gen(function* () {
    const git = (args: Array<string>) => exec(["git", ...args], { cwd: world.project });
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.name", "Tester"],
      ["config", "user.email", "test@example.com"],
      ["commit", "--allow-empty", "-m", "Initial"],
      ["update-ref", "refs/remotes/origin/main", "HEAD"],
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      ["checkout", "-b", "fix/cache"],
      ["remote", "add", "origin", `https://${PROJECT.gitlab}.git`],
    ]) {
      expect((yield* git(args)).exitCode).toBe(0);
    }
    const bin = yield* Effect.acquireRelease(FakeBin.make(`${world.home}/bin`), (bin) =>
      bin.restore(),
    );
    const real = Bun.which("git")!;
    yield* bin.add("git", `if [ "$1" = push ]; then ${onPush}; fi\nexec '${real}' "$@"`);
    const fake = yield* forgeOnPath(bin, "gitlab", {
      installed: true,
      loggedIn: [FORGE_HOST.gitlab, "gitlab.cego.dk"],
      login: "mk",
      mrs: [],
    });
    const client = yield* connect(world.state, {
      hostEnv: {
        ...(yield* suiteEnv),
        HC_SOCKET: Bun.env.HC_SOCKET!,
        HOME: world.home,
        COLLIE_CWD: world.project,
        COLLIE_FORGE_API: yield* serveForges(fake),
        PATH: Bun.env.PATH!,
      },
    }).pipe(Effect.orDie);
    const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
    const [made] = yield* door.act({
      actions: [{ kind: "create_task" as const, instruction: "Keep cached results" }],
      request: "create-task",
    });
    const task = made?.task ?? "";
    const start = (id: string, input: Readonly<Record<string, string>>) =>
      Effect.map(
        door.start({
          project: world.project,
          id,
          request: `start-${id}-${input.note ?? ""}`,
          input,
          task,
        }),
        ({ runId }) => runId,
      );
    const commit = Effect.fnUntraced(function* (subject: string) {
      expect((yield* git(["commit", "--allow-empty", "-m", subject])).exitCode).toBe(0);
      return Str.trim((yield* git(["rev-parse", "HEAD"])).stdout);
    });
    const file = `${world.home}/description.md`;
    yield* (yield* FileSystem.FileSystem).writeFileString(
      file,
      "Retain results across reconnects.",
    );
    const publish = (runId: string, request: string) =>
      client.publish({ runId, title: "Keep cached results", file, request });
    const push = (run: string, request: string) =>
      collie(world, ["run", "publish", run, "--push-only", "--skip-ci", "--request-id", request]);
    const changes = Effect.map(door.taskChanges({ task }), (read) => read!);
    return { door, client, fake, file, start, commit, publish, push, changes };
  });

const rowsOf = (read: TaskChangesRead) =>
  Arr.flatMap(read.changes, (change) =>
    Arr.map([...change.runs, ...(change.pushers ?? [])], (one) => ({
      change: change.id,
      run: one.run,
      did: one.did,
      heads: Arr.map(one.heads ?? [], (pushed) => pushed.head),
    })),
  );

test("a push-only publish after another Run opened the merge request reads as that Run's push, on the same merge request", () =>
  proves(
    "collie-task-pushes-",
    (world) =>
      Effect.gen(function* () {
        const { start, commit, publish, push, changes, fake } = yield* onTask(world);
        const opener = yield* start("plain", { note: "open" });
        const opened = yield* commit("Keep cached results");
        yield* publish(opener, "open");
        const pusher = yield* start("plain", { note: "push" });
        const pushed = yield* commit("Handle retries");
        expect((yield* push(pusher, "push")).envelope).toMatchObject({ ok: true });

        const read = yield* changes;
        expect((yield* fake.model()).mrs).toHaveLength(1);
        expect(Arr.map(read.changes, (one) => one.id)).toEqual([`${PROJECT.gitlab}!1`]);
        expect(rowsOf(read)).toEqual(
          expect.arrayContaining([
            { change: `${PROJECT.gitlab}!1`, run: opener, did: "opened", heads: [opened] },
            { change: `${PROJECT.gitlab}!1`, run: pusher, did: "pushed", heads: [pushed] },
          ]),
        );
      }),
    ["plain.workflow.ts"],
  ));

test("a full publish onto a merge request another Run opened reads as a push, and its relation stays opened", () =>
  proves(
    "collie-task-pushes-",
    (world) =>
      Effect.gen(function* () {
        const { start, commit, publish, changes, fake } = yield* onTask(world);
        const opener = yield* start("plain", { note: "open" });
        yield* commit("Keep cached results");
        yield* publish(opener, "open");
        const later = yield* start("plain", { note: "again" });
        const pushed = yield* commit("Handle retries");
        yield* publish(later, "again");

        const read = yield* changes;
        expect((yield* fake.model()).mrs).toHaveLength(1);
        const row = Arr.findFirst(read.changes[0]?.runs ?? [], (one) => one.run === later);
        expect(row._tag === "Some" ? row.value : null).toMatchObject({
          relation: "opened",
          did: "pushed",
          heads: [{ head: pushed }],
        });
      }),
    ["plain.workflow.ts"],
  ));

test.each(["none", "not-recorded"] as const)(
  "a Run that targeted the merge request and pushed nothing reads %s",
  (did) =>
    proves(
      "collie-task-pushes-",
      (world) =>
        Effect.gen(function* () {
          const { start, changes } = yield* onTask(world);
          const reviewer = yield* start("targeted", { target: `mr:${PROJECT.gitlab}!1` });
          if (did === "not-recorded") {
            using db = new Database(`${world.state}/host.db`);
            db.exec("PRAGMA busy_timeout = 5000");
            db.run(
              "UPDATE collie_migrations SET created_at = '2999-01-01 00:00:00' WHERE name = 'push_journal'",
            );
          }
          expect(rowsOf(yield* changes)).toEqual(
            expect.arrayContaining([
              { change: `${PROJECT.gitlab}!1`, run: reviewer, did, heads: [] },
            ]),
          );
        }),
      ["targeted.workflow.ts"],
    ),
);

test("a merge request only a push-only Run touched is listed with that Run as its pusher", () =>
  proves(
    "collie-task-pushes-",
    (world) =>
      Effect.gen(function* () {
        const { start, commit, push, changes, fake } = yield* onTask(world);
        yield* fake.set({
          ...(yield* fake.model()),
          mrs: [
            {
              project: PROJECT.gitlab,
              iid: "7",
              state: "open",
              sourceBranch: "fix/cache",
              targetBranch: "main",
            },
          ],
        });
        const pusher = yield* start("plain", { note: "push" });
        const pushed = yield* commit("Handle retries");
        expect((yield* push(pusher, "push")).envelope).toMatchObject({ ok: true });

        const read = yield* changes;
        expect(read.changes).toEqual([
          {
            id: `${PROJECT.gitlab}!7`,
            label: expect.stringContaining("!7"),
            url: `https://${PROJECT.gitlab}/-/merge_requests/7`,
            runs: [],
            pushers: [
              {
                installation: expect.any(String),
                run: pusher,
                workflow: "plain",
                did: "pushed",
                heads: [{ head: pushed, at: expect.any(String) }],
              },
            ],
          },
        ]);
      }),
    ["plain.workflow.ts"],
  ));

test("Implement's follow-up offer, taken on a Run that opened the merge request, pushes to that same merge request", () =>
  proves(
    "collie-task-pushes-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          `${world.install}/workflows/implement.workflow.ts`,
          `export { default } from "${root}workflows/implement.workflow.ts";\n`,
        );
        const { door, client, fake, publish } = yield* onTask(world);
        const started = yield* client
          .start({
            project: world.project,
            id: "implement",
            request: "failed",
            taskLabel: "take over work",
            input: { plan: "CACHE-12" },
            options: { branch: "feature" },
          })
          .pipe(Effect.orDie);
        const parent = yield* until(
          () => client.run({ runId: started.runId }).pipe(Effect.orDie),
          (view) => view?.status.status === "failed",
          world.state,
        );
        const cwd = parent!.cwd;
        const commit = Effect.fnUntraced(function* (subject: string) {
          expect(
            (yield* exec(["git", "commit", "--allow-empty", "-m", subject], { cwd })).exitCode,
          ).toBe(0);
          return Str.trim((yield* exec(["git", "rev-parse", "HEAD"], { cwd })).stdout);
        });
        const opened = yield* commit("Keep cached results");
        yield* publish(started.runId, "open");
        const child = yield* client
          .invoke({ runId: started.runId, offer: "follow-up", input: {}, request: "take-over" })
          .pipe(Effect.orDie);
        const took = yield* client.run({ runId: child.runId });
        expect(took).toMatchObject({
          workflow: "implement",
          parent: started.runId,
          cwd,
          input: { plan: "CACHE-12", recovery: `${world.state}/runs/${started.runId}` },
        });
        const pushed = yield* commit("Recover the work");
        yield* publish(child.runId, "recovered");

        expect((yield* fake.model()).mrs).toHaveLength(1);
        const read = (yield* door.taskChanges({ task: parent!.task! }))!;
        expect(Arr.map(read.changes, (one) => one.id)).toEqual([`${PROJECT.gitlab}!1`]);
        expect(rowsOf(read)).toEqual(
          expect.arrayContaining([
            { change: `${PROJECT.gitlab}!1`, run: started.runId, did: "opened", heads: [opened] },
            { change: `${PROJECT.gitlab}!1`, run: child.runId, did: "pushed", heads: [pushed] },
          ]),
        );
      }),
    [],
  ));

test.each(["default HEAD", "supplied HEAD"])("SDK publish pins %s and records the push", (source) =>
  proves(
    "collie-task-pushes-",
    (world) =>
      Effect.gen(function* () {
        const real = Bun.which("git")!;
        const { start, commit, file, changes, fake, client } = yield* onTask(
          world,
          `'${real}' commit --allow-empty -q -m 'Landed during the push' || exit $?`,
        );
        const remote = `${world.home}/origin.git`;
        expect((yield* exec(["git", "init", "--bare", remote])).exitCode).toBe(0);
        expect(
          (yield* exec(["git", "remote", "set-url", "--push", "origin", remote], {
            cwd: world.project,
          })).exitCode,
        ).toBe(0);
        const pushed = yield* commit("Keep cached results");
        const input = { note: "publish", file };
        const run = yield* start(
          "publishes-itself",
          source === "supplied HEAD" ? { ...input, head: "HEAD" } : input,
        );
        yield* until(
          () => client.run({ runId: run }).pipe(Effect.orDie),
          (view) => view?.status.status === "complete",
          world.state,
        );

        const received = yield* exec([
          "git",
          "--git-dir",
          remote,
          "rev-parse",
          "refs/heads/fix/cache",
        ]);
        expect(received.exitCode).toBe(0);
        expect(Str.trim(received.stdout)).toBe(pushed);
        const current = yield* exec(["git", "rev-parse", "HEAD"], { cwd: world.project });
        expect(current.exitCode).toBe(0);
        expect(Str.trim(current.stdout)).not.toBe(pushed);
        expect((yield* fake.model()).mrs).toHaveLength(1);
        expect(rowsOf(yield* changes)).toEqual([
          { change: `${PROJECT.gitlab}!1`, run, did: "opened", heads: [pushed] },
        ]);
      }),
    ["publishes-itself.workflow.ts"],
  ),
);
