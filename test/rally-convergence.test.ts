import * as Arr from "effect/Array";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Result, Schema, flow } from "effect";
import { Herdr } from "../src/herdr";
import { Registry, foundationLayer, loadEntry } from "../src/engine";
import { Store } from "../src/store";
import { agentsLayer } from "../src/agents";
import type { AgentHost } from "../src/agents";
import { Children, Host } from "../src/sdk";
import { settleRound } from "../src/output";
import type { Finding, SeenRound } from "../src/output";
import { told } from "../workflows/reviewing.ts";
import { Rig } from "./support/recorder";
import { exec } from "./support/command";
import { fixtures } from "./support/host";
import { fastForward, runEffect as runShared } from "./support/effect";
import { overHost } from "./support/records";
import { installFakeSkills } from "./support/defs";
import { FORGE_HOST, PROJECT } from "./support/forge";
import { commit, git, repo } from "./support/target-branch.fixture";
import { ROOT, until, watching } from "./support/watching";

const finding = (title: string, file = "src/thing.ts", severity: Finding["severity"] = "major") =>
  ({
    severity,
    title,
    file,
    detail: "needs a fix",
  }) satisfies Finding;

test("settleRound detects A -> B -> A oscillation across full round history", () => {
  const a = finding("missing null guard", "src/a.ts");
  const b = finding("wrong error code", "src/b.ts");
  const history: Array<SeenRound> = [];

  const r1 = settleRound({ live: [a], disputed: [], at: 1, history });
  expect(r1.go).toBe("fix");
  if (r1.go === "fix") {
    history.push({ at: 1, keys: r1.keys, files: r1.files, count: r1.keys.length });
  }

  const r2 = settleRound({ live: [b], disputed: [], at: 2, history });
  expect(r2.go).toBe("fix");
  if (r2.go === "fix") {
    history.push({ at: 2, keys: r2.keys, files: r2.files, count: r2.keys.length });
  }

  const r3 = settleRound({ live: [a], disputed: [], at: 3, history });
  expect(r3).toMatchObject({
    go: "halt",
    halt: "no_progress",
  });
  if (r3.go === "halt") {
    expect(r3.reason).toContain("oscillated back");
    expect(r3.reason).toContain("review 1");
  }
});

test("settleRound halts on non-shrinking same-file finding sets while allowing shrinking sets", () => {
  const history: Array<SeenRound> = [];

  const r1 = settleRound({
    live: [finding("issue 1", "src/a.ts"), finding("issue 2", "src/a.ts")],
    disputed: [],
    at: 1,
    history,
  });
  expect(r1.go).toBe("fix");
  if (r1.go === "fix") {
    history.push({ at: 1, keys: r1.keys, files: r1.files, count: r1.keys.length });
  }

  const r2 = settleRound({
    live: [finding("issue 3", "src/a.ts"), finding("issue 4", "src/a.ts")],
    disputed: [],
    at: 2,
    history,
  });
  expect(r2.go).toBe("fix");
  if (r2.go === "fix") {
    history.push({ at: 2, keys: r2.keys, files: r2.files, count: r2.keys.length });
  }

  const r3 = settleRound({
    live: [finding("issue 5", "src/a.ts"), finding("issue 6", "src/a.ts")],
    disputed: [],
    at: 3,
    history,
  });
  expect(r3).toMatchObject({
    go: "halt",
    halt: "no_progress",
  });
  if (r3.go === "halt") {
    expect(r3.reason).toContain("src/a.ts");
    expect(r3.reason).toContain("non-shrinking");
  }

  const shrinking: Array<SeenRound> = [];
  const s1 = settleRound({
    live: [finding("a", "src/s.ts"), finding("b", "src/s.ts"), finding("c", "src/s.ts")],
    disputed: [],
    at: 1,
    history: shrinking,
  });
  expect(s1.go).toBe("fix");
  if (s1.go === "fix") {
    shrinking.push({ at: 1, keys: s1.keys, files: s1.files, count: s1.keys.length });
  }
  const s2 = settleRound({
    live: [finding("d", "src/s.ts"), finding("e", "src/s.ts")],
    disputed: [],
    at: 2,
    history: shrinking,
  });
  expect(s2.go).toBe("fix");
  if (s2.go === "fix") {
    shrinking.push({ at: 2, keys: s2.keys, files: s2.files, count: s2.keys.length });
  }
  const s3 = settleRound({
    live: [finding("f", "src/s.ts")],
    disputed: [],
    at: 3,
    history: shrinking,
  });
  expect(s3.go).toBe("fix");
});

test("settleRound settles cleanly on late-round minor-only findings", () => {
  const minor = finding("prefer const", "src/a.ts", "minor");
  const r3 = settleRound({
    live: [minor],
    disputed: [],
    at: 3,
    history: [
      { at: 1, keys: ["src/a.ts::missing guard"], files: ["src/a.ts"], count: 1 },
      { at: 2, keys: ["src/b.ts::race"], files: ["src/b.ts"], count: 1 },
    ],
  });
  expect(r3).toEqual({ go: "clean", remaining: [minor] });
});

test("fresh Slice reviewer receives compact prior-round ledger in its own slot only from round 2 on", () => {
  const sampleLedger = [
    { round: 1, status: "settled" as const, file: "src/a.ts", title: "missing null guard" },
    {
      round: 1,
      status: "disputed" as const,
      file: "src/b.ts",
      title: "keep legacy name",
      reason: "the user ruled for the builder",
    },
  ];
  const round1 = told(
    {
      alone: true,
      target: "",
      plan: "/plan",
      proves: "feature",
      previous: "",
      answered: "",
      risks: "",
      at: 1,
      of: 5,
      disputed: [],
      priorLedger: sampleLedger,
    },
    { dir: "/run", id: "r-slice" },
  );
  expect(round1.previous.review).toBe("");
  expect(round1.prior_ledger).toBe("");

  const round2 = told(
    {
      alone: true,
      target: "",
      plan: "/plan",
      proves: "feature",
      previous: "",
      answered: "/run/fix-1.json",
      risks: "",
      at: 2,
      of: 5,
      disputed: [],
      priorLedger: sampleLedger,
    },
    { dir: "/run", id: "r-slice" },
  );
  expect(round2.previous.review).toBe("");
  expect(round2.prior_ledger).toContain("Prior-round finding ledger");
  expect(round2.prior_ledger).toContain("[R1 settled] src/a.ts — missing null guard");
  expect(round2.prior_ledger).toContain("[R1 disputed] src/b.ts — keep legacy name");
  expect(round2.prior_ledger).toContain("the user ruled for the builder");
});

describe("hosted rally convergence", () => {
  let rig: Rig;
  let dir: string;
  const runEffect = <A, E>(effect: Parameters<typeof runShared<A, E>>[0]) =>
    runShared(effect.pipe(overHost(() => dir)));

  beforeEach(() =>
    runEffect(
      Effect.gen(function* () {
        rig = yield* Rig.make();
        yield* rig.startCore();
        const fs = yield* FileSystem.FileSystem;
        dir = `${rig.root}/host`;
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.makeDirectory(rig.projectDir, { recursive: true });
        for (const args of [
          ["init", "-q"],
          ["config", "user.email", "t@example.com"],
          ["config", "user.name", "t"],
        ]) {
          yield* exec(["git", ...args], { cwd: rig.projectDir });
        }
        yield* fs.writeFileString(`${rig.projectDir}/thing.ts`, "export const one = 1;\n");
        yield* exec(["git", "add", "-A"], { cwd: rig.projectDir });
        yield* exec(["git", "commit", "-qm", "first"], { cwd: rig.projectDir });
      }),
    ),
  );

  afterEach(() => runEffect(rig.close()));

  const hostOf: () => AgentHost = () => ({
    dir,
    env: rig.pluginEnv(),
    herdr: new Herdr(rig.pluginEnv()),
    harness: "claude",
    model: "opus",
    permissions: "auto",
    compactAtTokens: 0,
    pollMs: 20,
    collectMs: 400,
  });

  const nothing = () => Effect.die("no children in this suite");

  test("a hosted rally halts on A -> B -> A oscillation at round 3 instead of churning to MAX_ROUNDS", () =>
    runEffect(
      Effect.gen(function* () {
        yield* rig.queueOutputs([
          {
            verdict: "findings",
            findings: [
              { title: "issue A", file: "src/a.ts", severity: "blocker", detail: "issue A" },
            ],
          },
          { verdict: "clean", fixed: [{ title: "issue A", file: "src/a.ts" }], checks: [] },
          {
            verdict: "findings",
            findings: [
              { title: "issue B", file: "src/b.ts", severity: "blocker", detail: "issue B" },
            ],
          },
          { verdict: "clean", fixed: [{ title: "issue B", file: "src/b.ts" }], checks: [] },
          {
            verdict: "findings",
            findings: [
              { title: "issue A", file: "src/a.ts", severity: "blocker", detail: "issue A" },
            ],
          },
        ]);
        const entry = yield* loadEntry(`${fixtures}/rally.workflow.ts`);
        const made = entry.make("rally@r-oscillate");
        const workflowLayer = made.layer.pipe(
          Layer.provideMerge(agentsLayer(hostOf())),
          Layer.provideMerge(
            Layer.succeed(Children)(Children.of({ start: nothing, result: nothing })),
          ),
          Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
        );
        // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Loaded workflows erase the author-declared error schema; this test inspects the captured result.
        const result = yield* made.workflow
          .execute({
            runId: "r-oscillate",
            input: { target: "the diff", cwd: rig.projectDir, rounds: 5 },
          })
          .pipe(Effect.result, Effect.provide(workflowLayer), Effect.scoped, Effect.orDie);
        expect(result._tag).toBe("Success");
        if (result._tag === "Success") {
          expect(String(result.success)).toContain("no_progress");
          expect(String(result.success)).toContain("oscillated back");
        }
        expect(Arr.filter(yield* rig.cmds(), (cmd) => cmd === "terminal.send")).toHaveLength(5);
      }),
    ));

  test("shipped rally() in workflows/reviewing.ts halts on A -> B -> A oscillation at round 3", () =>
    runEffect(
      Effect.gen(function* () {
        const runId = "r-shipped-rally-osc";
        yield* rig.queueOutputs([
          {
            verdict: "findings",
            summary: "issue A",
            findings: [
              { title: "issue A", file: "src/a.ts", severity: "blocker", detail: "issue A" },
            ],
            fixed: [],
            disputed: [],
            dropped: [],
          },
          {
            verdict: "clean",
            findings: [],
            fixed: [{ title: "issue A", note: "fixed A" }],
            disputed: [],
            checks: [],
          },
          {
            verdict: "findings",
            summary: "issue B",
            findings: [
              { title: "issue B", file: "src/b.ts", severity: "blocker", detail: "issue B" },
            ],
            fixed: [],
            disputed: [],
            dropped: [],
          },
          {
            verdict: "clean",
            findings: [],
            fixed: [{ title: "issue B", note: "fixed B" }],
            disputed: [],
            checks: [],
          },
          {
            verdict: "findings",
            summary: "issue A again",
            findings: [
              { title: "issue A", file: "src/a.ts", severity: "blocker", detail: "issue A" },
            ],
            fixed: [],
            disputed: [],
            dropped: [],
          },
        ]);

        const ran = yield* Effect.gen(function* () {
          yield* (yield* Store).admit({
            request: `req-${runId}`,
            run: runId,
            workflow: "static-rally",
            project: rig.projectDir,
            input: {},
            provenance: {},
            options: {},
            generation: "static-rally@1",
            execution: `execution-${runId}`,
            task: null,
            parent: null,
          });
          const entry = yield* loadEntry(`${fixtures}/static-rally.workflow.ts`);
          const made = entry.make(`static-rally@${runId}`);
          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Loaded workflows erase the author-declared error schema; this test inspects the captured result.
          const result = yield* made.workflow
            .execute({ runId, input: { cwd: rig.projectDir, fixes: false } })
            .pipe(Effect.provide(made.layer), Effect.result);
          return { result };
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              agentsLayer(hostOf()),
              Layer.succeed(Children)(Children.of({ start: nothing, result: nothing })),
            ).pipe(Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir }))),
          ),
          Effect.scoped,
          Effect.orDie,
        );

        expect(ran.result._tag).toBe("Success");
        if (ran.result._tag === "Success") {
          expect(ran.result.success).toContain("no_progress");
          expect(ran.result.success).toContain("oscillated back");
        }
        expect(Arr.filter(yield* rig.cmds(), (cmd) => cmd === "terminal.send")).toHaveLength(5);
      }),
    ));

  test("shipped review.workflow.ts Fix findings loop halts on A -> B -> A oscillation at round 3", () =>
    runEffect(
      Effect.gen(function* () {
        yield* exec(["git", "branch", "-M", "master"], { cwd: rig.projectDir });
        yield* exec(["git", "update-ref", "refs/remotes/origin/master", "HEAD"], {
          cwd: rig.projectDir,
        });
        yield* exec(["git", "checkout", "-qb", "feature/osc"], { cwd: rig.projectDir });
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${rig.projectDir}/thing.ts`, "export const one = 2;\n");
        yield* exec(["git", "add", "-A"], { cwd: rig.projectDir });
        yield* exec(["git", "commit", "-qm", "change thing"], { cwd: rig.projectDir });

        const runId = "r-review-wf-osc";
        yield* rig.queueOutputs([
          {
            verdict: "findings",
            summary: "issue A",
            findings: [
              { title: "issue A", file: "src/a.ts", severity: "blocker", detail: "issue A" },
            ],
            fixed: [],
            disputed: [],
            dropped: [],
          },
          {
            verdict: "clean",
            findings: [],
            fixed: [{ title: "issue A", note: "fixed A" }],
            disputed: [],
            checks: [],
          },
          {
            verdict: "findings",
            summary: "issue B",
            findings: [
              { title: "issue B", file: "src/b.ts", severity: "blocker", detail: "issue B" },
            ],
            fixed: [],
            disputed: [],
            dropped: [],
          },
          {
            verdict: "clean",
            findings: [],
            fixed: [{ title: "issue B", note: "fixed B" }],
            disputed: [],
            checks: [],
          },
          {
            verdict: "findings",
            summary: "issue A again",
            findings: [
              { title: "issue A", file: "src/a.ts", severity: "blocker", detail: "issue A" },
            ],
            fixed: [],
            disputed: [],
            dropped: [],
          },
        ]);

        const reviewEntry = new URL("../workflows/review.workflow.ts", import.meta.url).pathname;
        const prompts: Array<string> = [];
        yield* Effect.gen(function* () {
          yield* (yield* Store).admit({
            request: `req-${runId}`,
            run: runId,
            workflow: "review",
            project: rig.projectDir,
            input: { target: "branch" },
            provenance: {},
            options: {},
            generation: "review@1",
            execution: `execution-${runId}`,
            task: null,
            parent: null,
          });
          const entry = yield* loadEntry(reviewEntry);
          const made = entry.make(`review@${runId}`);
          // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- Loaded workflows erase the author-declared error schema; this test inspects the captured result.
          yield* made.workflow
            .execute({ runId, input: { target: "branch" } })
            .pipe(Effect.provide(made.layer), Effect.result);
        }).pipe(
          Effect.provide(
            Layer.effect(Host)(
              Effect.map(Host, (baseHost) =>
                Host.of({
                  ...baseHost,
                  checkoutReviewed: () =>
                    Effect.succeed({ cwd: rig.projectDir, branch: "feature/osc" }),
                  asking: (_id, question) => {
                    prompts.push(question.prompt);
                    return Effect.succeed(
                      question.name === "post-1" ? "Fix findings" : "Don't post",
                    );
                  },
                }),
              ),
            ).pipe(
              Layer.provideMerge(agentsLayer(hostOf())),
              Layer.provideMerge(
                Layer.succeed(Children)(Children.of({ start: nothing, result: nothing })),
              ),
              Layer.provideMerge(foundationLayer({ dir, userDir: rig.userDir })),
            ),
          ),
          Effect.scoped,
          Effect.orDie,
        );

        expect(Arr.join(prompts, "\n")).toContain("oscillated back");
        expect(Arr.filter(yield* rig.cmds(), (cmd) => cmd === "terminal.send")).toHaveLength(5);
      }),
    ));
});

const encodeJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Json)), Result.getOrThrow);
const OWED = { writes: [], output: null, owed: true };

const waitForPrompt = (hostDir: string, run: string, step: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = `${hostDir}/agents/${run}/${step}.prompt.md`;
    return yield* until(
      () => fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
      (text) => text !== "",
    );
  });

const writeStepOutput = (hostDir: string, run: string, step: string, output: Schema.Json) =>
  Effect.gen(function* () {
    yield* (yield* FileSystem.FileSystem).writeFileString(
      `${hostDir}/agents/${run}/${step}.json`,
      encodeJson(output),
    );
  });

describe("shipped implement Slice prior-round ledger", () => {
  let sliceRig: Rig;
  let plan: string;

  beforeAll(() =>
    runShared(
      Effect.gen(function* () {
        sliceRig = yield* Rig.make();
        yield* sliceRig.startCore();
        yield* installFakeSkills(sliceRig.root);
        yield* repo(sliceRig, false, false);
        const fs = yield* FileSystem.FileSystem;
        plan = `${sliceRig.root}/plan`;
        yield* fs.makeDirectory(`${plan}/issues`, { recursive: true });
        yield* fs.writeFileString(`${plan}/SPEC.md`, "# Build a widget\n");
        yield* fs.writeFileString(
          `${plan}/issues/01-first.md`,
          "# Build the widget\n\n**Domain:** backend\n",
        );
        yield* sliceRig.queueOutputs([
          OWED,
          {
            verdict: "findings",
            summary: "A fixed, B dropped, D disputed, C raised.",
            findings: [
              { severity: "major", file: "src/c.ts", title: "issue C", detail: "needs C" },
            ],
            fixed: [{ file: "src/a.ts", title: "issue A", note: "verified fixed" }],
            dropped: [
              {
                severity: "minor",
                file: "src/b.ts",
                title: "issue B",
                reason: "not required by spec",
              },
            ],
            disputed: [
              {
                severity: "major",
                file: "src/d.ts",
                title: "issue D",
                detail: "legacy name",
                reason: "builder kept legacy name",
              },
            ],
            scope_met: false,
          },
          OWED,
          {
            verdict: "clean",
            summary: "All settled.",
            findings: [],
            fixed: [{ file: "src/c.ts", title: "issue C", note: "verified fixed" }],
            disputed: [],
            dropped: [],
            scope_met: true,
          },
          OWED,
        ]);
      }),
    ),
  );

  afterAll(() => runShared(sliceRig.close()));

  test("shipped implement Slice reviews accumulate prior-round ledger for round 2+ fresh reviewers", () =>
    runShared(
      fastForward(
        Effect.scoped(
          Effect.gen(function* () {
            const host = watching(sliceRig, undefined, {}, false, "20 millis");
            const forge = yield* host.gitlab({
              installed: true,
              loggedIn: [FORGE_HOST.gitlab, "gitlab.cego.dk"],
              login: "tester",
              defaultBranch: "master",
              mrs: [],
            });

            return yield* host.session(
              forge,
              Effect.gen(function* () {
                const fs = yield* FileSystem.FileSystem;
                const registry = yield* Registry;
                yield* registry.load(`${ROOT}workflows/implement.workflow.ts`);
                const door = yield* host.door;
                yield* door.declare({ frontDoor: "desktop" });
                const hostDir = host.dir();
                const [createdProject] = yield* door.act({
                  actions: [{ kind: "project_create", name: "Collie", repository: PROJECT.gitlab }],
                  request: "proj-ledger",
                });
                const [createdTask] = yield* door.act({
                  actions: [
                    {
                      kind: "create_task",
                      instruction: "Build widget",
                      project: createdProject?.project ?? "",
                    },
                  ],
                  request: "task-ledger",
                });

                const { runId } = yield* door.start({
                  project: sliceRig.projectDir,
                  id: "implement",
                  request: "start-impl-ledger",
                  task: createdTask?.task ?? "",
                  input: { plan },
                });

                const commitAndReport = (
                  step: string,
                  file: string,
                  content: string,
                  req: string,
                ) =>
                  Effect.gen(function* () {
                    yield* waitForPrompt(hostDir, runId, step);
                    const view = (yield* registry.view(runId))!;
                    yield* fs.writeFileString(`${view.cwd}/${file}`, content);
                    yield* git(view.cwd, "add", file);
                    yield* commit(view.cwd, `Update widget ${req}`);
                    const head = yield* git(view.cwd, "rev-parse", "HEAD");
                    yield* door.publish({
                      runId,
                      pushOnly: true,
                      file: "",
                      title: "",
                      request: req,
                    });
                    yield* writeStepOutput(hostDir, runId, step, {
                      changed: `Updated ${file}`,
                      fixed_on_the_way: [],
                      assumed: [],
                      head,
                    });
                  });

                yield* commitAndReport("01-first.md", "widget.txt", "v1\n", "push-1");
                const r1Prompt = yield* waitForPrompt(hostDir, runId, "01-first.review-1");
                expect(r1Prompt).not.toContain("Prior-round finding ledger");

                yield* commitAndReport("01-first.round-2", "widget.txt", "v2\n", "push-2");
                const r2Prompt = yield* waitForPrompt(hostDir, runId, "01-first.review-2-1");
                expect(r2Prompt).toContain("Prior-round finding ledger");
                expect(r2Prompt).toContain("[R1 settled] src/a.ts — issue A");
                expect(r2Prompt).toContain(
                  "[R1 settled] src/b.ts — issue B (not required by spec)",
                );
                expect(r2Prompt).toContain(
                  "[R1 disputed] src/d.ts — issue D (builder kept legacy name)",
                );
              }),
            );
          }),
        ),
      ),
    ));
});
