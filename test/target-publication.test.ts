import { expect, test } from "bun:test";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Str from "effect/String";
import { Effect, FileSystem, Result, Schema, flow } from "effect";
import { Registry, runDir } from "../src/engine";
import { exec } from "./support/command";
import { installFakeSkills } from "./support/defs";
import { fastForward, runEffect } from "./support/effect";
import { FORGE_HOST, PROJECT } from "./support/forge";
import { Rig } from "./support/recorder";
import { ROOT, until, watching } from "./support/watching";

const SHARED = "feature/x";
const PREVIOUS_MR = `https://${PROJECT.gitlab}/-/merge_requests/10`;
const OWED = { writes: [], output: null, owed: true };
const CLEAN = {
  verdict: "clean",
  summary: "The change matches the plan.",
  findings: [],
  dropped: [],
  fixed: [],
  scope_met: true,
};
const json = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Json)), Result.getOrThrow);
const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  exec(["git", ...args], { cwd }).pipe(
    Effect.map((done) => {
      expect(done.exitCode, done.stderr).toBe(0);
      return Str.trim(done.stdout);
    }),
  );
const commit = (cwd: string, title: string) =>
  git(cwd, "-c", "user.name=Tester", "-c", "user.email=t@example.com", "commit", "-qm", title);

const repo = (rig: Rig) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = rig.projectDir;
    const origin = `${rig.root}/origin.git`;
    yield* git(cwd, "init", "-q", "-b", "master");
    yield* git(cwd, "init", "-q", "--bare", "-b", "master", origin);
    yield* git(cwd, "remote", "add", "origin", origin);
    yield* git(cwd, "remote", "add", "upstream", `https://${PROJECT.gitlab}.git`);
    yield* fs.writeFileString(`${cwd}/base.txt`, "base\n");
    yield* git(cwd, "add", ".");
    yield* commit(cwd, "Start repository");
    yield* git(cwd, "switch", "-qc", SHARED);
    yield* fs.writeFileString(`${cwd}/shared.txt`, "shared\n");
    yield* git(cwd, "add", ".");
    yield* commit(cwd, "Build shared foundation");
    yield* git(cwd, "switch", "-q", "master");
    yield* fs.writeFileString(`${cwd}/default.txt`, "master moved\n");
    yield* git(cwd, "add", ".");
    yield* commit(cwd, "Move default");
    yield* git(cwd, "push", "-q", "origin", "master", SHARED);
    yield* git(cwd, "remote", "set-head", "origin", "master");
    yield* fs.writeFileString(
      `${rig.userDir}/verify.json`,
      '[{"name":"unit","executable":"true","argv":[],"cwd":"worktree"}]',
    );
  });

const planAt = (at: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${at}/issues`, { recursive: true });
    yield* fs.writeFileString(`${at}/SPEC.md`, "# Build a picker\n");
    yield* fs.writeFileString(
      `${at}/issues/01-first.md`,
      "# Build the picker\n\n**Checks:** unit\n",
    );
    return at;
  });

const prompt = (dir: string, run: string, step: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = `${dir}/agents/${run}/${step}.prompt.md`;
    return yield* until(
      () => fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
      (text) => text !== "",
      120,
    ).pipe(
      Effect.catchCause(() =>
        Effect.gen(function* () {
          const current = yield* (yield* Registry).view(run);
          const prompts = yield* fs
            .readDirectory(`${dir}/agents/${run}`)
            .pipe(Effect.orElseSucceed(() => []));
          throw new Error(
            `No ${step} prompt for ${run}: ${json({
              status: current?.status.status ?? null,
              prompts,
            })}`,
          );
        }),
      ),
    );
  });

const report = (prompt: string, output: Schema.Json) =>
  Effect.gen(function* () {
    const path = /^OUTPUT_PATH: (.+)$/m.exec(prompt)?.[1];
    expect(path).toBeDefined();
    yield* (yield* FileSystem.FileSystem).writeFileString(path!, json(output));
  });

const publishFrom = (prompt: string) => {
  const command =
    /^collie run publish (\S+)(?: --onto (\S+))? --title "<title>" --file <file> --request-id <request>$/m.exec(
      prompt,
    );
  expect(command, "the delivery agent must have a command it can publish with").not.toBeNull();
  return { runId: command![1]!, onto: command![2] };
};

test.each([
  "shared",
  "default",
  "plan chain",
  "forge plan chain",
  "plan offer",
  "recovery",
  "forge recovery",
] as const)(
  "shipped implement reviews and publishes through the front door after a %s start",
  (mode) =>
    runEffect(
      fastForward(
        Effect.gen(function* () {
          const rig = yield* Rig.scoped();
          const host = watching(rig);
          yield* rig.startCore();
          yield* installFakeSkills(rig.root);
          yield* repo(rig);
          const forgeTarget = mode === "forge recovery" || mode === "forge plan chain";
          const forge = yield* host.gitlab({
            installed: true,
            loggedIn: [FORGE_HOST.gitlab, "gitlab.cego.dk"],
            login: "tester",
            mrs: forgeTarget
              ? [
                  {
                    project: PROJECT.gitlab,
                    iid: "10",
                    state: "open",
                    head: "abc123",
                    targetBranch: SHARED,
                  },
                ]
              : [],
          });
          const planning =
            mode === "plan chain" || mode === "forge plan chain" || mode === "plan offer";
          yield* rig.queueOutputs([
            ...(planning
              ? [OWED, { verdict: "clean", findings: [], issues_dir: "plan/issues", tickets: 1 }]
              : []),
            OWED,
            CLEAN,
            OWED,
          ]);
          yield* host.session(
            forge,
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const registry = yield* Registry;
              const implement = yield* registry.load(`${ROOT}workflows/implement.workflow.ts`);
              yield* registry.load(`${ROOT}workflows/plan.workflow.ts`);
              const door = yield* host.door;
              const project = rig.projectDir;
              const dir = host.dir();
              const target = mode === "default" ? "master" : SHARED;
              const base = yield* git(project, "rev-parse", `origin/${target}`);
              const start = { project, request: "start" };
              const recovering = mode === "recovery" || mode === "forge recovery";
              let runId: string;
              if (planning) {
                const input = {
                  goal: "Build a picker",
                  // oxlint-disable-next-line unicorn/no-thenable -- the workflow input selects its next action.
                  then: mode === "plan offer" ? "" : "implement",
                };
                const parent = yield* door.start({
                  ...start,
                  id: "plan",
                  input: forgeTarget ? input : { ...input, onto: SHARED },
                });
                if (forgeTarget) {
                  yield* registry.mergeRequest(parent.runId, PREVIOUS_MR);
                }
                yield* planAt(`${runDir(dir, parent.runId)}/plan`);
                yield* report(yield* prompt(dir, parent.runId, "spec"), {
                  verdict: "clean",
                  findings: [],
                  spec: "plan/SPEC.md",
                  slug: "picker",
                  outcome: "feature",
                  decided: [],
                });
                if (mode === "plan offer") {
                  yield* until(
                    () => registry.view(parent.runId),
                    (view) =>
                      Arr.some(view?.waiting ?? [], (question) => question.name === "next-1"),
                    120,
                  );
                  yield* door.answer({
                    runId: parent.runId,
                    decision: "next-1",
                    value: "Finish planning",
                    request: "finish-plan",
                  });
                  yield* until(
                    () => registry.status(parent.runId),
                    (one) => one.status === "complete",
                    120,
                  );
                  runId = (yield* door.invoke({
                    runId: parent.runId,
                    offer: "implement-now",
                    input: {},
                    request: "implement-now",
                  })).runId;
                } else {
                  runId = `${parent.runId}.implement`;
                }
              } else {
                let recovery: string | undefined;
                if (recovering) {
                  const earlier = yield* planAt(`${rig.root}/earlier`);
                  const predecessor = yield* registry.start({
                    generation: implement,
                    project,
                    request: "predecessor",
                    handsOver: true,
                    input:
                      mode === "recovery" ? { plan: earlier, onto: SHARED } : { plan: earlier },
                  });
                  if (mode === "forge recovery") {
                    yield* registry.mergeRequest(predecessor.runId, PREVIOUS_MR);
                  }
                  recovery = runDir(dir, predecessor.runId);
                }
                const plan = yield* planAt(`${rig.root}/picker`);
                const input = {
                  plan,
                  // oxlint-disable-next-line unicorn/no-thenable -- the workflow input selects its next action.
                  then: "finish",
                };
                const recovered = recovery === undefined ? input : { ...input, recovery };
                runId = (yield* door.start({
                  ...start,
                  id: "implement",
                  input: mode === "shared" ? { ...input, onto: SHARED } : recovered,
                })).runId;
              }

              const build = yield* prompt(dir, runId, recovering ? "recovery" : "01-first.md");
              const view = (yield* registry.view(runId))!;
              expect(yield* git(view.cwd, "rev-parse", "HEAD")).toBe(base);
              yield* fs.writeFileString(`${view.cwd}/ours.txt`, "the picker\n");
              yield* git(view.cwd, "add", "ours.txt");
              yield* commit(view.cwd, "Build the picker");
              const head = yield* git(view.cwd, "rev-parse", "HEAD");
              yield* door.publish({
                runId,
                pushOnly: true,
                file: "",
                title: "",
                request: "push-build",
              });
              yield* report(build, {
                changed: "Built the picker",
                fixed_on_the_way: [],
                assumed: [],
                head,
              });
              const delivery = yield* prompt(dir, runId, "mr");
              const review = recovering ? "recovery.review-1" : "01-first.review-1";
              expect(yield* prompt(dir, runId, review)).toContain(base);
              expect(yield* git(view.cwd, "diff", "--name-only", `${base}..HEAD`)).toBe("ours.txt");

              const file = `${runDir(dir, runId)}/description.txt`;
              yield* fs.writeFileString(file, "Build the requested picker.");
              const opened = yield* door.publish({
                ...publishFrom(delivery),
                file,
                title: "Build the picker",
                request: "publish-delivery",
              });
              const model = yield* forge.model();
              const mr = Option.getOrUndefined(
                Arr.findFirst(model.mrs, (one) => one.sourceBranch === view.branch),
              );
              yield* forge.set({
                ...model,
                mrs: Arr.map(model.mrs, (one) =>
                  one === mr
                    ? {
                        ...one,
                        head,
                        mergeable: "yes",
                        checks: [{ name: "test", state: "passed" }],
                        checksUrl: `https://${PROJECT.gitlab}/-/pipelines/3100`,
                      }
                    : one,
                ),
              });
              yield* report(delivery, {
                verdict: "clean",
                findings: [],
                mr_url: opened.url,
                pushed: true,
              });
              if (mode === "plan offer") {
                yield* until(
                  () => registry.view(runId),
                  (after) => Arr.some(after?.waiting ?? [], (question) => question.name === "next"),
                  120,
                );
                yield* door.answer({
                  runId,
                  decision: "next",
                  value: "Finish",
                  request: "finish-build",
                });
              }
              expect(yield* registry.result(runId)).toBe(opened.url);
              expect(mr).toMatchObject({ targetBranch: target });
            }),
          );
        }),
        100,
      ),
    ),
);
