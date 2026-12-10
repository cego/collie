import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Effect, Fiber, FileSystem, Schema } from "effect";
import { proves, collie } from "./support/world";
import { until } from "./support/host";
import type { World } from "./support/world";
import { exec } from "./support/command";
import { FakeBin } from "./support/bin";
import { forgeOnPath, serveForges, PROJECT, FORGE_HOST } from "./support/forge";

const Started = Schema.Struct({ runId: Schema.String });

const publishing = (
  world: World,
  forge: "github" | "gitlab",
  commit: ReadonlyArray<string>,
  onto?: string,
  start?: (world: World, env: Record<string, string>) => Effect.Effect<ReadonlyArray<string>>,
) =>
  Effect.gen(function* () {
    const git = (args: Array<string>) => exec(["git", ...args], { cwd: world.project });
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.name", "Tester"],
      ["config", "user.email", "test@example.com"],
      ["commit", "--allow-empty", "-m", "Initial"],
      ["update-ref", "refs/remotes/origin/main", "HEAD"],
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      ...(onto === undefined ? [] : [["update-ref", `refs/remotes/origin/${onto}`, "HEAD"]]),
      ["checkout", "-b", "fix/cache"],
      ["remote", "add", "origin", `https://${PROJECT[forge]}.git`],
      ["commit", "--allow-empty", ...commit],
    ]) {
      expect((yield* git(args)).exitCode).toBe(0);
    }
    if (onto !== undefined) {
      const bare = `${world.home}/origin.git`;
      for (const args of [
        ["init", "--bare", bare],
        ["remote", "add", "upstream", `https://${PROJECT[forge]}.git`],
        ["remote", "set-url", "origin", bare],
        ["push", "origin", `refs/remotes/origin/${onto}:refs/heads/${onto}`],
      ]) {
        expect((yield* git(args)).exitCode).toBe(0);
      }
    }
    const bin = yield* Effect.acquireRelease(FakeBin.make(`${world.home}/bin`), (bin) =>
      bin.restore(),
    );
    const real = Bun.which("git")!;
    yield* bin.add(
      "git",
      `echo "$*" >> '${world.home}/git-calls'\nif [ "$1" = remote ] && [ -p '${world.home}/hold-remote' ]; then cat '${world.home}/hold-remote' > /dev/null; fi\nif [ "$1" = push ]; then echo "$*" >> '${world.home}/pushes'; exit 0; fi\nexec '${real}' "$@"`,
    );
    const fake = yield* forgeOnPath(bin, forge, {
      installed: true,
      loggedIn: [FORGE_HOST[forge], "gitlab.cego.dk"],
      login: "mk",
      mrs: [],
    });
    const api = yield* serveForges(fake);
    const env = { COLLIE_FORGE_API: api, PATH: Bun.env.PATH! };
    const started = yield* collie(
      world,
      start !== undefined
        ? yield* start(world, env)
        : onto === undefined
          ? ["run", "start", "plain", "--input", "note=cache"]
          : ["run", "start", "targets", "--input", "note=cache", "--onto", onto],
      env,
    );
    expect(started.envelope.error).toBeUndefined();
    const { runId } = yield* Schema.decodeUnknownEffect(Started)(started.envelope.data);
    const file = `${world.home}/description.md`;
    yield* (yield* FileSystem.FileSystem).writeFileString(
      file,
      "Retain results across reconnects.",
    );
    const publish = (request: string, ...more: Array<string>) =>
      collie(world, [
        "run",
        "publish",
        runId,
        "--title",
        "Keep cached results",
        "--file",
        file,
        ...more,
        "--request-id",
        request,
      ]);
    const push = (request: string) =>
      collie(world, ["run", "publish", runId, "--push-only", "--skip-ci", "--request-id", request]);
    const full = Str.trim((yield* git(["rev-parse", "HEAD"])).stdout);
    return {
      git,
      fake,
      runId,
      file,
      publish,
      push,
      pushes: `${world.home}/pushes`,
      calls: `${world.home}/git-calls`,
      holdRemote: `${world.home}/hold-remote`,
      pinned: `push origin ${full}^{commit}:refs/heads/fix/cache`,
      earlyLine: `push origin ${full}^{commit}:refs/heads/fix/cache${forge === "gitlab" ? " -o ci.skip" : ""}\n`,
    };
  });

test.each(["github", "gitlab"] as const)(
  "%s publishing checks text before an early push, and refuses --skip-ci alone",
  (forge) =>
    proves(
      "collie-publish-",
      (world) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { git, fake, runId, file, publish, push, pushes } = yield* publishing(
            world,
            forge,
            ["-m", "Keep cached results", "-m", "Built by this Run."],
          );
          const sha = Str.trim((yield* git(["rev-parse", "--short", "HEAD"])).stdout);
          const skipCiRefused = yield* collie(world, [
            "run",
            "publish",
            runId,
            "--file",
            file,
            "--skip-ci",
            "--request-id",
            "skip-ci-with-mr",
          ]);
          expect(skipCiRefused.envelope.error?.message).toContain("--skip-ci requires --push-only");
          const refused = yield* publish("leak");
          expect(refused.envelope.ok).toBe(false);
          expect(refused.envelope.error?.message).toContain(sha);
          expect(refused.envelope.error?.message).toContain("this Run");
          expect(yield* fs.exists(pushes)).toBe(false);
          expect((yield* fake.model()).mrs).toEqual([]);
          const earlyRefused = yield* push("early-leak");
          expect(earlyRefused.envelope.ok).toBe(false);
          expect(earlyRefused.envelope.error?.message).toContain(sha);
          expect(earlyRefused.envelope.error?.message).toContain("this Run");
          expect(yield* fs.exists(pushes)).toBe(false);
          expect(
            (yield* git(["commit", "--amend", "--allow-empty", "-m", "Keep cached results"]))
              .exitCode,
          ).toBe(0);
          const full = Str.trim((yield* git(["rev-parse", "HEAD"])).stdout);
          const earlyPushed = yield* push("early-clean");
          expect(earlyPushed.envelope).toMatchObject({ ok: true, data: { pushed: true } });
          expect((yield* push("early-clean")).envelope).toEqual(earlyPushed.envelope);
          expect((yield* fake.model()).mrs).toEqual([]);
          expect(yield* fs.readFileString(pushes)).toBe(
            `push origin ${full}^{commit}:refs/heads/fix/cache${forge === "gitlab" ? " -o ci.skip" : ""}\n`,
          );
        }),
      ["plain.workflow.ts"],
    ),
);

test.each(["github", "gitlab"] as const)(
  "%s publishing opens once and notes the existing request",
  (forge) =>
    proves(
      "collie-publish-",
      (world) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { git, fake, runId, file, publish, push, pushes, pinned, earlyLine } =
            yield* publishing(world, forge, ["-m", "Keep cached results"]);
          const opened = yield* publish("clean");
          expect(opened.envelope).toMatchObject({ ok: true });
          expect((yield* publish("clean")).envelope).toEqual(opened.envelope);
          expect((yield* fake.model()).mrs).toHaveLength(1);
          expect(yield* fs.readFileString(pushes)).toBe(`${pinned}\n`);
          const shown = yield* collie(world, ["run", "show", runId]);
          const view = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ run: Schema.Struct({ mr: Schema.String }) }),
          )(shown.envelope.data);
          expect(view.run.mr).toBe(
            `https://${PROJECT[forge]}/${forge === "github" ? "pull" : "-/merge_requests"}/1`,
          );
          expect((yield* push("existing-push")).envelope.ok).toBe(true);
          expect(Arr.flatten(Rec.values((yield* fake.model()).notes ?? {}))).toEqual([]);
          yield* fs.writeFileString(file, "Also retain results after a timeout.");
          expect((yield* publish("note")).envelope.ok).toBe(true);
          const model = yield* fake.model();
          expect(model.mrs).toHaveLength(1);
          expect(Arr.flatten(Rec.values(model.notes ?? {}))).toEqual([
            `Also retain results after a timeout.\n\n<!-- collie:${runId} -->`,
          ]);
          expect((yield* git(["update-ref", "refs/remotes/origin/stable", "HEAD"])).exitCode).toBe(
            0,
          );
          expect(
            (yield* git([
              "commit",
              "--allow-empty",
              "-m",
              "Handle retries",
              "-m",
              "Verified by this Run.",
            ])).exitCode,
          ).toBe(0);
          expect((yield* git(["update-ref", "refs/remotes/origin/main", "HEAD"])).exitCode).toBe(0);
          yield* fake.set({
            ...model,
            mrs: Arr.map(model.mrs, (mr) => ({ ...mr, targetBranch: "stable" })),
          });
          expect((yield* publish("existing-target")).envelope.error?.message).toContain("this Run");
          expect(yield* fs.readFileString(pushes)).toBe(`${pinned}\n${earlyLine}${pinned}\n`);
        }),
      ["plain.workflow.ts"],
    ),
);

test.each(["github", "gitlab"] as const)(
  "%s publishing a Run started onto a branch opens its request onto that branch",
  (forge) =>
    proves(
      "collie-onto-",
      (world) =>
        Effect.gen(function* () {
          const { fake, publish } = yield* publishing(
            world,
            forge,
            ["-m", "Keep cached results"],
            "feature/x",
          );
          expect((yield* publish("onto")).envelope).toMatchObject({ ok: true });
          expect(Arr.map((yield* fake.model()).mrs, (mr) => mr.targetBranch)).toEqual([
            "feature/x",
          ]);
        }),
      ["targets.workflow.ts"],
    ),
);

test.each(["github", "gitlab"] as const)(
  "%s publishing a Run started into a Task queued onto a branch, naming none, opens its request onto that branch",
  (forge) =>
    proves(
      "collie-task-onto-",
      (world) =>
        Effect.gen(function* () {
          const { fake, publish } = yield* publishing(
            world,
            forge,
            ["-m", "Keep cached results"],
            "feature/x",
            (at, env) =>
              collie(
                at,
                ["task", "create", "--instruction", "Keep cached results", "--onto", "feature/x"],
                env,
              ).pipe(
                Effect.flatMap(({ envelope }) =>
                  Schema.decodeUnknownEffect(Schema.Struct({ task: Schema.String }))(envelope.data),
                ),
                Effect.map(({ task }) => [
                  "run",
                  "start",
                  "targets",
                  "--task",
                  task,
                  "--input",
                  "note=cache",
                  "--input",
                  "onto=",
                ]),
                Effect.orDie,
              ),
          );
          expect((yield* publish("task-onto")).envelope).toMatchObject({ ok: true });
          expect(Arr.map((yield* fake.model()).mrs, (mr) => mr.targetBranch)).toEqual([
            "feature/x",
          ]);
        }),
      ["targets.workflow.ts"],
    ),
);

test.each(["github", "gitlab"] as const)(
  "%s publishing a Run that takes a target branch but names none opens its request onto the default branch",
  (forge) =>
    proves(
      "collie-no-onto-",
      (world) =>
        Effect.gen(function* () {
          const { fake, publish } = yield* publishing(
            world,
            forge,
            ["-m", "Keep cached results"],
            "feature/x",
            () =>
              Effect.succeed([
                "run",
                "start",
                "targets",
                "--input",
                "note=cache",
                "--input",
                "onto=",
              ]),
          );
          expect((yield* publish("no-onto")).envelope).toMatchObject({ ok: true });
          expect(Arr.map((yield* fake.model()).mrs, (mr) => mr.targetBranch)).toEqual(["main"]);
        }),
      ["targets.workflow.ts"],
    ),
);

test.each(["github", "gitlab"] as const)(
  "%s publishing with --replace-description opens a request with the file, and refuses --push-only",
  (forge) =>
    proves(
      "collie-replace-",
      (world) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { fake, runId, publish, pushes } = yield* publishing(world, forge, [
            "-m",
            "Keep cached results",
          ]);
          const replace = (request: string, ...more: Array<string>) =>
            publish(request, "--replace-description", ...more);
          expect((yield* replace("opened")).envelope.ok).toBe(true);
          expect(Arr.map((yield* fake.model()).mrs, (mr) => mr.body)).toEqual([
            `Retain results across reconnects.\n\n<!-- collie:${runId} -->`,
          ]);
          const pushed = yield* fs.readFileString(pushes);
          const pushOnly = yield* replace("push-only", "--push-only");
          expect(pushOnly.envelope.error?.message).toContain(
            "--replace-description cannot be used with --push-only",
          );
          expect(yield* fs.readFileString(pushes)).toBe(pushed);
        }),
      ["plain.workflow.ts"],
    ),
);

test.each(["github", "gitlab"] as const)(
  "%s publishing with --replace-description replaces the open request's description",
  (forge) =>
    proves(
      "collie-replace-",
      (world) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { fake, runId, file, publish } = yield* publishing(world, forge, [
            "-m",
            "Keep cached results",
          ]);
          const replace = (request: string) => publish(request, "--replace-description");
          const descriptions = Effect.map(fake.model(), (model) =>
            Arr.map(model.mrs, (mr) => mr.body),
          );
          expect((yield* publish("opened")).envelope.ok).toBe(true);
          yield* fs.writeFileString(file, "Also retain results for this Run.");
          const refused = yield* replace("leak");
          expect(refused.envelope.error?.message).toContain("description: ");
          expect(refused.envelope.error?.message).toContain("this Run");
          expect(yield* descriptions).toEqual([
            `Retain results across reconnects.\n\n<!-- collie:${runId} -->`,
          ]);
          yield* fs.writeFileString(file, "Also retain results after a timeout.");
          expect((yield* replace("replaced")).envelope).toMatchObject({ ok: true });
          const model = yield* fake.model();
          expect(Arr.map(model.mrs, (mr) => mr.body)).toEqual([
            `Also retain results after a timeout.\n\n<!-- collie:${runId} -->`,
          ]);
          expect(Arr.flatten(Rec.values(model.notes ?? {}))).toEqual([]);
          expect(Arr.flatten(Rec.values(model.replies ?? {}))).toEqual([]);
          expect((yield* publish("replaced")).envelope.ok).toBe(false);
          expect((yield* fake.model()).notes ?? {}).toEqual({});
        }),
      ["plain.workflow.ts"],
    ),
);

const BRANCH_READ = "rev-parse --verify --quiet fix/cache^{commit}";
// WARNING: only a push asks Git sync to read fix/cache, and this is that read's last command.
const readAfterPush = (log: string) =>
  Arr.some(
    Arr.dropWhile(Str.split(log, "\n"), (line) => !Str.startsWith("push ")(line)),
    (line) => line === BRANCH_READ,
  );

test("a push-only publish runs no Git command before its push that its answer does not need", () =>
  proves(
    "collie-publish-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { git, push, calls, runId } = yield* publishing(world, "gitlab", [
          "-m",
          "Keep cached results",
        ]);
        const full = Str.trim((yield* git(["rev-parse", "HEAD"])).stdout);
        const base = Str.trim(
          (yield* git(["rev-parse", "--verify", "refs/remotes/origin/main"])).stdout,
        );
        expect((yield* collie(world, ["run", "wait", runId])).envelope.ok).toBe(true);
        yield* fs.writeFileString(calls, "");
        expect((yield* push("warm")).envelope.ok).toBe(true);
        yield* until(() => fs.readFileString(calls), readAfterPush);
        yield* fs.writeFileString(calls, "");
        expect((yield* push("read-once")).envelope.ok).toBe(true);
        const ran = Str.split(Str.trim(yield* fs.readFileString(calls)), "\n");
        expect(Arr.takeWhile(ran, (line) => !Str.startsWith("push ")(line))).toEqual([
          "symbolic-ref -q HEAD",
          "rev-parse refs/heads/fix/cache",
          `rev-parse --verify -q ${full}^{commit}`,
          "remote get-url origin",
          "symbolic-ref -q HEAD",
          "symbolic-ref --quiet refs/remotes/origin/HEAD",
          `merge-base -- refs/remotes/origin/main ${full}`,
          `log --format=%h%x00%s%x00%B%x00 ${base}..${full}`,
        ]);
      }),
    ["plain.workflow.ts"],
  ));

test("a publish refuses when the checkout leaves its branch while the forge is looked up", () =>
  proves(
    "collie-publish-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { git, push, calls, pushes, holdRemote, runId } = yield* publishing(world, "gitlab", [
          "-m",
          "Keep cached results",
        ]);
        expect((yield* collie(world, ["run", "wait", runId])).envelope.ok).toBe(true);
        expect((yield* exec(["mkfifo", holdRemote])).exitCode).toBe(0);
        yield* fs.writeFileString(calls, "");
        const pending = yield* Effect.forkChild(push("switched"));
        yield* until(() => fs.readFileString(calls), Str.includes("remote get-url origin"));
        expect((yield* git(["checkout", "-q", "-b", "elsewhere"])).exitCode).toBe(0);
        yield* fs.writeFileString(holdRemote, "go\n");
        yield* fs.remove(holdRemote);
        const refused = yield* Fiber.join(pending);
        expect(refused.envelope.error?.message).toContain("no longer on fix/cache");
        expect(yield* fs.exists(pushes)).toBe(false);
      }),
    ["plain.workflow.ts"],
  ));
