import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Schema } from "effect";
import { sectionOf } from "../src/board-model";
import { Registry, runDir } from "../src/engine";
import { resetExecutors } from "../src/executors";
import { toolNamed } from "../src/tools";
import { exec } from "./support/command";
import { installFakeSkills } from "./support/defs";
import { runEffect } from "./support/effect";
import { serveFrontDoor } from "./support/findings-session";
import { root, until } from "./support/host";
import { Rig } from "./support/recorder";
import { watching } from "./support/watching";
import { collie } from "./support/world";
import type { World } from "./support/world";

const PROJECT = "gitlab.cego.dk/mk/collie";
const NO_FORGE = { installed: true, loggedIn: [], login: "mk", mrs: [] };

const git = (args: ReadonlyArray<string>, cwd: string) =>
  exec(["git", "-c", "user.name=mk", "-c", "user.email=mk@example.com", ...args], { cwd }).pipe(
    Effect.filterOrElse(
      (ran) => ran.exitCode === 0,
      (ran) => Effect.die(new Error(`git ${Arr.join(args, " ")}: ${ran.stderr}`)),
    ),
  );

const setupRepo = (rig: Rig) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(rig.projectDir, { recursive: true });
    yield* git(["init", "-q", "--bare", `${rig.root}/origin.git`], rig.root);
    yield* git(["init", "-q", "-b", "main"], rig.projectDir);
    yield* git(["remote", "add", "origin", `https://${PROJECT}.git`], rig.projectDir);
    yield* git(
      ["config", `url.${rig.root}/origin.git.insteadOf`, `https://${PROJECT}.git`],
      rig.projectDir,
    );
    yield* git(["commit", "-q", "--allow-empty", "-m", "start"], rig.projectDir);
    yield* git(["push", "-q", "origin", "main"], rig.projectDir);
    yield* git(
      ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
      rig.projectDir,
    );
    yield* git(["config", "--unset-all", `url.${rig.root}/origin.git.insteadOf`], rig.projectDir);
    yield* git(["remote", "set-url", "origin", `https://${PROJECT}.git`], rig.projectDir);
    yield* git(["remote", "set-url", "--push", "origin", `${rig.root}/origin.git`], rig.projectDir);
  });

const decodeRunId = Schema.decodeUnknownEffect(Schema.Struct({ run: Schema.String }));
const decodeString = Schema.decodeUnknownEffect(Schema.String);

test("Architecture serves only deferred candidates across front doors, scopes Implement selected to the candidate, and carries the report to single-finding offers", () =>
  runEffect(
    Effect.gen(function* () {
      resetExecutors();
      const rig = yield* Rig.scoped();
      yield* rig.startCore();
      yield* installFakeSkills(rig.root);
      yield* setupRepo(rig);
      const fs = yield* FileSystem.FileSystem;
      const reportPath = `${rig.root}/ARCHITECTURE.md`;
      yield* fs.writeFileString(reportPath, "# Architecture report\n");
      yield* rig.queueOutputs([
        {
          verdict: "findings",
          findings: [{ severity: "major", title: "Incidental blocker" }],
          report: reportPath,
          applied: ["Merged two registries"],
          deferred: [
            {
              severity: "major",
              file: "src/cache.ts",
              line: 12,
              title: "Split cache",
              detail: "Decouple eviction from storage",
            },
            {
              severity: "minor",
              file: "src/log.ts",
              line: 5,
              title: "Trim logs",
              detail: "Drop noisy line",
            },
          ],
          slug: "one-registry",
          outcome: "refactor",
        },
        {},
        { summary: "done", findings: [] },
      ]);
      const host = watching(rig, undefined, {}, true, "20 millis");
      const forge = yield* host.gitlab(NO_FORGE);
      const world: World = {
        install: root,
        user: rig.userDir,
        state: rig.stateDir,
        config: rig.userDir,
        home: rig.root,
        project: rig.projectDir,
      };
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const { client, env } = yield* serveFrontDoor(host, [
            "architecture",
            "implement",
            "investigate",
            "plan",
          ]);
          const arch = (yield* client.start({
            project: rig.projectDir,
            id: "architecture",
            request: "arch-deferred",
            input: { goal: "Survey registries" },
          })).runId;
          const menu = yield* until(
            () => host.status(arch),
            (view) => (view?.waiting.length ?? 0) > 0,
          );
          const archDir = runDir(rig.stateDir, arch);
          yield* fs.makeDirectory(`${archDir}/plan/issues`, { recursive: true });
          yield* fs.writeFileString(`${archDir}/plan/SPEC.md`, "# Main Architecture Plan\n");
          yield* fs.writeFileString(
            `${archDir}/plan/issues/01-main.md`,
            "# 01: Merge registries\n\n**Repo:** .\n**Domain:** general\n",
          );

          const whileWaiting = yield* client.offers({ runId: arch });
          expect(
            Arr.filter(
              whileWaiting,
              (one) => one.selects !== undefined && one.unavailable === null,
            ),
          ).toEqual([]);

          yield* client.answer({
            runId: arch,
            decision: menu!.waiting[0]!.name,
            value: "Stop here",
            request: "arch-stop",
          });
          yield* until(
            () => host.status(arch),
            (view) => view?.status.status === "complete",
          );

          const f1 = `${arch}-F1`;
          const f2 = `${arch}-F2`;
          const boardFindings = yield* client.runFindings({ runId: arch });
          expect(boardFindings).toHaveLength(2);
          expect(boardFindings).toMatchObject([
            { id: f1, title: "Split cache", status: "open", report: reportPath },
            { id: f2, title: "Trim logs", status: "open", report: reportPath },
          ]);
          const cliFindings = yield* collie(world, ["run", "findings", arch], env.raw);
          expect(cliFindings.envelope).toMatchObject({
            ok: true,
            data: { findings: [{ id: f1 }, { id: f2 }] },
          });
          const chatRun = yield* toolNamed("collie_run")!.call(env, { run: arch });
          expect(chatRun).toContain(f1);
          expect(chatRun).toContain(f2);
          expect(chatRun).not.toContain("Incidental blocker");
          expect(chatRun).not.toContain("Merged two registries");

          const offers = yield* client.offers({ runId: arch });
          expect(
            Arr.map(
              Arr.filter(offers, (one) => one.unavailable === null),
              (one) => [one.id, one.selects],
            ),
          ).toEqual([
            ["implement-selected", "many"],
            ["investigate-further", "one"],
            ["plan-this", "one"],
          ]);

          const took = yield* collie(
            world,
            ["run", "action", arch, "implement-selected", "--input", `findings=["${f1}"]`],
            env.raw,
          );
          expect(took.envelope.ok).toBe(true);
          const { run: implChild } = yield* decodeRunId(took.envelope.data);
          expect((yield* host.status(implChild))?.input).toMatchObject({
            plan: archDir,
            findings: [f1],
          });
          const planPromptPath = `${rig.stateDir}/agents/${implChild}/plan.prompt.md`;
          yield* until(
            () => fs.exists(planPromptPath),
            (exists) => exists,
          );
          const planPrompt = yield* fs.readFileString(planPromptPath);
          expect(planPrompt).toContain(f1);
          expect(planPrompt).toContain("Split cache");
          expect(planPrompt).toContain("Decouple eviction from storage");
          expect(planPrompt).toContain(reportPath);
          expect(planPrompt).not.toContain("Trim logs");
          expect(planPrompt).not.toContain("Main Architecture Plan");

          expect(yield* client.runFindings({ runId: arch })).toMatchObject([
            {
              id: f1,
              status: "taken",
              disposition: { offer: "implement-selected", run: implChild },
            },
            { id: f2, status: "open" },
          ]);

          const invChild = yield* client.invoke({
            runId: arch,
            offer: "investigate-further",
            input: { findings: [f2] },
            request: "arch-inv-f2",
          });
          const invGoal = yield* decodeString((yield* host.status(invChild.runId))?.input.goal);
          expect(invGoal).toContain(f2);
          expect(invGoal).toContain("Trim logs");
          expect(invGoal).toContain("Drop noisy line");
          expect(invGoal).toContain(reportPath);
          expect(invGoal).not.toContain("Split cache");
        }),
      );
    }).pipe(Effect.scoped, Effect.orDie),
  ));

test("Architecture keeps Implement now on its own plan, adds no hold when deferred is empty, and releases the hold when the last deferred candidate is dismissed", () =>
  runEffect(
    Effect.gen(function* () {
      resetExecutors();
      const rig = yield* Rig.scoped();
      yield* rig.startCore();
      yield* installFakeSkills(rig.root);
      yield* setupRepo(rig);
      const fs = yield* FileSystem.FileSystem;
      yield* rig.queueOutputs([
        {
          verdict: "clean",
          findings: [],
          report: "plan/ARCHITECTURE.md",
          applied: ["Everything done"],
          deferred: [],
          slug: "no-deferred",
          outcome: "refactor",
        },
        {
          verdict: "clean",
          findings: [],
          report: "plan/ARCHITECTURE.md",
          applied: [],
          deferred: [{ severity: "major", title: "One deferred" }],
          slug: "one-deferred",
          outcome: "refactor",
        },
        {
          verdict: "clean",
          findings: [],
          report: "plan/ARCHITECTURE.md",
          applied: [],
          deferred: [{ severity: "minor", title: "Later cleanup" }],
          slug: "implement-plan",
          outcome: "refactor",
        },
        {},
      ]);
      const host = watching(rig, undefined, {}, true, "20 millis");
      const forge = yield* host.gitlab(NO_FORGE);
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const { client, cardFor } = yield* serveFrontDoor(host, [
            "architecture",
            "implement",
            "investigate",
            "plan",
          ]);
          const registry = yield* Registry;

          const empty = (yield* client.start({
            project: rig.projectDir,
            id: "architecture",
            request: "arch-empty",
            input: { goal: "Clean sweep" },
          })).runId;
          const emptyMenu = yield* until(
            () => host.status(empty),
            (view) => (view?.waiting.length ?? 0) > 0,
          );
          yield* client.answer({
            runId: empty,
            decision: emptyMenu!.waiting[0]!.name,
            value: "Stop here",
            request: "empty-stop",
          });
          yield* until(
            () => host.status(empty),
            (view) => view?.status.status === "complete",
          );
          expect(yield* client.runFindings({ runId: empty })).toEqual([]);
          expect(
            Arr.filter(yield* client.offers({ runId: empty }), (one) => one.unavailable === null),
          ).toEqual([]);
          const emptyCard = yield* until(
            () => cardFor(empty),
            (card) => card?.state === "done",
          );
          expect(emptyCard?.landed).toBe(true);

          const held = (yield* client.start({
            project: rig.projectDir,
            id: "architecture",
            request: "arch-held",
            input: { goal: "One deferred" },
          })).runId;
          const heldMenu = yield* until(
            () => host.status(held),
            (view) => (view?.waiting.length ?? 0) > 0,
          );
          yield* client.answer({
            runId: held,
            decision: heldMenu!.waiting[0]!.name,
            value: "Stop here",
            request: "held-stop",
          });
          yield* until(
            () => host.status(held),
            (view) => view?.status.status === "complete",
          );
          const waitingCard = yield* until(
            () => cardFor(held),
            (card) => card?.state === "done",
          );
          expect(sectionOf(waitingCard!)).toBe("waiting");
          expect(waitingCard?.landed).toBe(false);
          yield* client.setFinding({
            runId: held,
            id: `${held}-F1`,
            status: "dismissed",
            reason: "Not needed",
            request: "dismiss-held",
          });
          yield* until(
            () => cardFor(held),
            (card) => card?.landed === true,
          );

          const now = (yield* client.start({
            project: rig.projectDir,
            id: "architecture",
            request: "arch-impl-now",
            input: { goal: "Build plan now" },
          })).runId;
          const nowMenu = yield* until(
            () => host.status(now),
            (view) => (view?.waiting.length ?? 0) > 0,
          );
          const nowPlan = `${runDir(rig.stateDir, now)}/plan`;
          yield* fs.makeDirectory(`${nowPlan}/issues`, { recursive: true });
          yield* fs.writeFileString(`${nowPlan}/SPEC.md`, "# Agreed Architecture Plan\n");
          yield* fs.writeFileString(
            `${nowPlan}/issues/01-one.md`,
            "# 01: Agreed slice\n\n**Blocked by:** None\n**Repo:** .\n**Domain:** general\n\n## Acceptance criteria\n- [ ] Done\n",
          );
          yield* client.answer({
            runId: now,
            decision: nowMenu!.waiting[0]!.name,
            value: "Implement now",
            request: "now-go",
          });
          const childView = yield* until(
            () =>
              Effect.map(registry.scoped({ _tag: "live" }), (runs) =>
                Option.getOrUndefined(
                  Arr.findFirst(runs, (one) => one.parent === now && one.workflow === "implement"),
                ),
              ),
            (one) => one !== undefined,
          );
          expect(childView?.input).toEqual({ plan: nowPlan });
          expect(Str.endsWith("/plan")(yield* decodeString(childView?.input.plan))).toBe(true);
        }),
      );
    }).pipe(Effect.scoped, Effect.orDie),
  ));
