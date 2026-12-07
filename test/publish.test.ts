import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { Effect, FileSystem, Schema } from "effect";
import { proves, collie } from "./support/world";
import { exec } from "./support/command";
import { FakeBin } from "./support/bin";
import { forgeOnPath, serveForges, PROJECT, FORGE_HOST } from "./support/forge";

const Started = Schema.Struct({ runId: Schema.String });

test.each(["github", "gitlab"] as const)(
  "%s publishing checks early pushes, then opens once and notes the existing request",
  (forge) =>
    proves(
      "collie-publish-",
      (world) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const git = (args: Array<string>) => exec(["git", ...args], { cwd: world.project });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.name", "Tester"],
            ["config", "user.email", "test@example.com"],
            ["commit", "--allow-empty", "-m", "Initial"],
            ["update-ref", "refs/remotes/origin/main", "HEAD"],
            ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
            ["checkout", "-b", "fix/cache"],
            ["remote", "add", "origin", `https://${PROJECT[forge]}.git`],
            ["commit", "--allow-empty", "-m", "Keep cached results", "-m", "Built by this Run."],
          ]) {
            expect((yield* git(args)).exitCode).toBe(0);
          }
          const sha = Str.trim((yield* git(["rev-parse", "--short", "HEAD"])).stdout);
          const bin = yield* Effect.acquireRelease(FakeBin.make(`${world.home}/bin`), (bin) =>
            bin.restore(),
          );
          const real = Bun.which("git")!;
          yield* bin.add(
            "git",
            `if [ "$1" = push ]; then echo "$*" >> '${world.home}/pushes'; exit 0; fi\nexec '${real}' "$@"`,
          );
          const fake = yield* forgeOnPath(bin, forge, {
            installed: true,
            loggedIn: [FORGE_HOST[forge], "gitlab.cego.dk"],
            login: "mk",
            mrs: [],
          });
          const api = yield* serveForges(fake);
          const started = yield* collie(world, ["run", "start", "plain", "--input", "note=cache"], {
            COLLIE_FORGE_API: api,
            PATH: Bun.env.PATH!,
          });
          const { runId } = yield* Schema.decodeUnknownEffect(Started)(started.envelope.data);
          const file = `${world.home}/description.md`;
          yield* fs.writeFileString(file, "Retain results across reconnects.");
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
          const publish = (request: string, title = "Keep cached results") =>
            collie(world, [
              "run",
              "publish",
              runId,
              "--title",
              title,
              "--file",
              file,
              "--request-id",
              request,
            ]);
          const refused = yield* publish("leak");
          expect(refused.envelope.ok).toBe(false);
          expect(refused.envelope.error?.message).toContain(sha);
          expect(refused.envelope.error?.message).toContain("this Run");
          expect(yield* fs.exists(`${world.home}/pushes`)).toBe(false);
          expect((yield* fake.model()).mrs).toEqual([]);
          const push = (request: string) =>
            collie(world, [
              "run",
              "publish",
              runId,
              "--push-only",
              "--skip-ci",
              "--request-id",
              request,
            ]);
          const earlyRefused = yield* push("early-leak");
          expect(earlyRefused.envelope.ok).toBe(false);
          expect(earlyRefused.envelope.error?.message).toContain(sha);
          expect(earlyRefused.envelope.error?.message).toContain("this Run");
          expect(yield* fs.exists(`${world.home}/pushes`)).toBe(false);
          expect(
            (yield* git(["commit", "--amend", "--allow-empty", "-m", "Keep cached results"]))
              .exitCode,
          ).toBe(0);
          const full = Str.trim((yield* git(["rev-parse", "HEAD"])).stdout);
          const pinned = `push origin ${full}^{commit}:refs/heads/fix/cache`;
          const earlyPushed = yield* push("early-clean");
          expect(earlyPushed.envelope).toMatchObject({ ok: true, data: { pushed: true } });
          expect((yield* push("early-clean")).envelope).toEqual(earlyPushed.envelope);
          expect((yield* fake.model()).mrs).toEqual([]);
          const earlyLine = `${pinned}${forge === "gitlab" ? " -o ci.skip" : ""}\n`;
          expect(yield* fs.readFileString(`${world.home}/pushes`)).toBe(earlyLine);
          const opened = yield* publish("clean");
          expect(opened.envelope).toMatchObject({ ok: true });
          expect((yield* publish("clean")).envelope).toEqual(opened.envelope);
          expect((yield* fake.model()).mrs).toHaveLength(1);
          expect(yield* fs.readFileString(`${world.home}/pushes`)).toBe(`${earlyLine}${pinned}\n`);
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
          expect(yield* fs.readFileString(`${world.home}/pushes`)).toBe(
            `${earlyLine}${pinned}\n${earlyLine}${pinned}\n`,
          );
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
          const git = (args: Array<string>) => exec(["git", ...args], { cwd: world.project });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.name", "Tester"],
            ["config", "user.email", "test@example.com"],
            ["commit", "--allow-empty", "-m", "Initial"],
            ["update-ref", "refs/remotes/origin/main", "HEAD"],
            ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
            ["checkout", "-b", "fix/cache"],
            ["remote", "add", "origin", `https://${PROJECT[forge]}.git`],
            ["commit", "--allow-empty", "-m", "Keep cached results"],
          ]) {
            expect((yield* git(args)).exitCode).toBe(0);
          }
          const bin = yield* Effect.acquireRelease(FakeBin.make(`${world.home}/bin`), (bin) =>
            bin.restore(),
          );
          const real = Bun.which("git")!;
          yield* bin.add(
            "git",
            `if [ "$1" = push ]; then echo "$*" >> '${world.home}/pushes'; exit 0; fi\nexec '${real}' "$@"`,
          );
          const fake = yield* forgeOnPath(bin, forge, {
            installed: true,
            loggedIn: [FORGE_HOST[forge], "gitlab.cego.dk"],
            login: "mk",
            mrs: [],
          });
          const api = yield* serveForges(fake);
          const started = yield* collie(world, ["run", "start", "plain", "--input", "note=cache"], {
            COLLIE_FORGE_API: api,
            PATH: Bun.env.PATH!,
          });
          const { runId } = yield* Schema.decodeUnknownEffect(Started)(started.envelope.data);
          const file = `${world.home}/description.md`;
          const replace = (request: string, ...more: Array<string>) =>
            collie(world, [
              "run",
              "publish",
              runId,
              "--title",
              "Keep cached results",
              "--file",
              file,
              "--replace-description",
              ...more,
              "--request-id",
              request,
            ]);
          const descriptions = Effect.map(fake.model(), (model) =>
            Arr.map(model.mrs, (mr) => mr.body),
          );
          yield* fs.writeFileString(file, "Retain results across reconnects.");
          expect((yield* replace("opened")).envelope.ok).toBe(true);
          expect(yield* descriptions).toEqual([
            `Retain results across reconnects.\n\n<!-- collie:${runId} -->`,
          ]);
          const pushes = yield* fs.readFileString(`${world.home}/pushes`);
          const pushOnly = yield* replace("push-only", "--push-only");
          expect(pushOnly.envelope.error?.message).toContain(
            "--replace-description cannot be used with --push-only",
          );
          expect(yield* fs.readFileString(`${world.home}/pushes`)).toBe(pushes);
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
        }),
      ["plain.workflow.ts"],
    ),
);
