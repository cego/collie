import * as Arr from "effect/Array";
import { recordLaunch } from "../src/launches";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Rec from "effect/Record";
import { afterEach, beforeEach, expect } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { TestClock } from "effect/testing";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Order,
  Schema,
  flow,
  Result,
} from "effect";
import { forgeHttpOnPath, forgeOnPath, runOnPath } from "./support/forge";
import type { FakeMr } from "./support/forge";
import { Rig, TEST_LOGIN as LOGIN } from "./support/recorder";
import { FakeBin } from "./support/bin";
import {
  branchFor,
  branchListed,
  checkoutFor,
  destinationLock,
  mutates,
  pruneWorktrees,
  repositoryName,
  roams,
} from "../src/worktree";
import type { BranchAsk, BranchSource } from "../src/worktree";
import type { KeptVerdicts } from "../src/cleanup";
import type { AgentEntry } from "../src/registry";
import type { RunFacts } from "../src/runs";
import { madeRun, runFacts } from "./support/records";
import {
  buildCachesSweeper,
  keptVerdicts,
  beginPass,
  measurementTreesSweeper,
  renovateClonesSweeper,
  runCheckoutsSweeper,
  settlingOf,
  sweep,
  worktreesSweeper,
} from "../src/cleanup";
import { buildBoard } from "../src/board";
import { Branches, branchKey } from "../src/branches";
import { readEnv } from "../src/env";
import { recordDisposition } from "../src/disposition";
import { MergeRequests, MrEntry } from "../src/merge-requests";
import type { TaskRecord } from "../src/task";
import { epochMs } from "../src/time";
import { withLock } from "../src/lock";
import { NOTHING_SETTLING, onBranch, reviewingDir } from "../src/worktree";
import type { Settling } from "../src/worktree";
import { encodeCheckRecord } from "../src/check-processes";
import { RUNNING_CHECK, RunRecords } from "../src/run-records";
import { shell } from "../src/mr";
import { Herdr, HerdrError } from "../src/herdr";
import { processOf } from "../src/processes";
import type { CompactionPorts, Stopped } from "../src/compaction";
import { shardedTest } from "./support/sharded";

export const SHARES = 2;

export const register = (share: number) => {
  const test = shardedTest(share, SHARES);

  const asJson = flow(
    Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
    Result.getOrThrow,
  );

  class UnreadableCore extends Herdr {
    override agentList() {
      return Effect.fail(new HerdrError({ message: "core unavailable", detail: "" }));
    }
  }

  let rig: Rig;
  let bin: FakeBin;
  let recorded: Array<RunFacts>;
  let registered: Array<AgentEntry>;
  let listedCheckouts: Array<{ path: string; branch: string }>;
  let releasedAs: string | null;
  let releases: number;
  let liveAs: string | null;
  let claims: Array<{ path: string; locked: boolean }>;
  let settling: Settling;

  const join = (...parts: Array<string>) =>
    pipe_(Arr.join(parts, "/"), Str.replaceAll(/\/+/g, "/"));

  const readLines = Effect.fn("worktreeTest.readLines")(function* (file: string) {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
    return Arr.filter(Str.split(text, "\n"), (line) => line !== "");
  });

  const askedIn = Effect.fn("worktreeTest.askedIn")(function* () {
    const lines = yield* readLines(gitLog());
    return Arr.map(lines, (line) => {
      const [cwd, command = ""] = Str.split(line, "\t");
      return { cwd, command };
    });
  });

  const asked = Effect.fn("worktreeTest.asked")(function* () {
    return Arr.map(yield* askedIn(), (call) => call.command);
  });

  const killedTerminals = () =>
    Effect.map(rig.calls(), (calls) =>
      Arr.map(
        Arr.filter(calls, (call) => call.cmd === "terminal.kill"),
        (call) => call.params?.terminal,
      ),
    );

  const liveAgent = Effect.fn("worktreeTest.liveAgent")(function* (
    previousPane: string,
    cwd: string,
    status = "idle",
    foregroundCwd?: string,
  ) {
    yield* (yield* FileSystem.FileSystem).makeDirectory(cwd, { recursive: true });
    const name = `impl-${previousPane}`;
    const entry = Option.getOrUndefined(
      Arr.findFirst(registered, (one) => one.paneId === previousPane),
    );
    const terminalId = yield* rig.addAgent(name, cwd, { run: entry?.runId ?? "other-run" });
    const core = yield* rig.startCore();
    yield* core.report(name, status);
    if (foregroundCwd !== undefined) {
      core.cd(name, foregroundCwd);
    }
    if (entry !== undefined) {
      registered = Arr.map(registered, (one) =>
        one === entry ? { ...one, paneId: terminalId } : one,
      );
      yield* recordLaunch({
        agent: name,
        output: `${rig.stateDir}/agents/${entry.runId}/${previousPane}.json`,
        reused: false,
        runId: entry.runId,
        operation: previousPane,
        role: "implementer",
        workflow: "implement",
        harness: "claude",
        terminalId,
      });
    }
    return terminalId;
  });

  beforeEach(() =>
    runOnPath(
      Effect.gen(function* () {
        rig = yield* Rig.make();
        yield* rig.startCore();
        bin = yield* FakeBin.make(join(rig.root, "bin"));
        recorded = [];
        registered = [];
        listedCheckouts = [];
        releasedAs = null;
        releases = 0;
        liveAs = null;
        claims = [];
        settling = NOTHING_SETTLING;
      }),
    ),
  );

  afterEach(() =>
    runOnPath(
      Effect.gen(function* () {
        yield* bin.restore();
        yield* rig.close();
      }),
    ),
  );

  const gitLog = () => join(rig.root, "git.log");

  const fakeGitAnswering = (
    answers: Record<string, string>,
    refusals: Record<string, string> = {},
    scripts: Record<string, string> = {},
    warning = "",
  ) => {
    const branches = Arr.join(
      [
        ...Arr.map(
          Arr.filter(Rec.toEntries(answers), ([match]) => !(match in refusals)),
          ([match, out]) => `  "${match}"*) printf '%b' "${out}" ;;`,
        ),
        ...Arr.map(
          Rec.toEntries(refusals),
          ([match, why]) => `  "${match}"*) printf '%b' "${why}" >&2; exit 1 ;;`,
        ),
        ...Arr.map(Rec.toEntries(scripts), ([match, body]) => `  "${match}"*) ${body} ;;`),
        "  *) exit 1 ;;",
      ],
      "\n",
    );
    // WARNING: the directory as well as the question: a command about the repository runs where it outlives the checkout being removed.
    return bin.add(
      "git",
      `printf '%s\\t%s\\n' "$PWD" "$*" >> "${gitLog()}"\n${warning && `echo "${warning}" >&2\n`}case "$*" in\n${branches}\nesac`,
    );
  };

  const gitAnswers = (branch = "add-picker", remoteBranches: Array<string> = []) => ({
    "remote get-url origin": "git@gitlab.example.com:acme/app.git",
    fetch: "",
    "symbolic-ref --short refs/remotes/origin/HEAD": "origin/master",
    ...Rec.fromEntries(
      Arr.flatMap(["master", ...remoteBranches], (ref) => [
        [`rev-parse --verify origin/${ref}`, "deadbeef"],
        [`rev-parse --verify --quiet refs/remotes/origin/${ref}`, "deadbeef"],
        [`rev-parse --verify --quiet origin/${ref}^{commit}`, "deadbeef"],
      ]),
    ),
    "rev-parse --abbrev-ref HEAD": branch,
    // WARNING: every generated name is put to git before it is used as one.
    "check-ref-format": "",
  });

  const fakeGit = (branch = "add-picker", remoteBranches: Array<string> = []) =>
    fakeGitAnswering(gitAnswers(branch, remoteBranches));

  const porcelain = (checkouts: ReadonlyArray<{ path: string; branch: string }>) =>
    Arr.join(
      Arr.map(checkouts, (c) => `worktree ${c.path}\nbranch refs/heads/${c.branch}\n`),
      "\n",
    );

  const fakeGitWithCheckouts = (
    checkouts: ReadonlyArray<{ path: string; branch: string }>,
    opts: {
      branch?: string;
      remoteBranches?: Array<string>;
      refusals?: Record<string, string>;
      scripts?: Record<string, string>;
    } = {},
  ) =>
    fakeGitAnswering(
      {
        ...gitAnswers(opts.branch ?? "add-picker", opts.remoteBranches ?? []),
        "worktree list --porcelain": porcelain(checkouts),
        "branch ": "",
      },
      opts.refusals ?? {},
      {
        "worktree add": String.raw`for a in "$@"; do case "$a" in /*) mkdir -p "$a" && printf "gitdir: $a/.gitdir\n" > "$a/.git"; break ;; esac; done`,
        "worktree remove": 'for a in "$@"; do case "$a" in /*) rm -rf "$a"; break ;; esac; done',
        ...opts.scripts,
      },
    );

  const SHIPPED_STRATEGIES = {
    plan: "work-source",
    target: "diff-target",
    repository: "gitlab-repository",
  };

  const plan = (
    inputs: Record<string, string>,
    explicit?: string,
    extra: Partial<BranchAsk> = {},
  ) =>
    branchFor({
      cwd: rig.projectDir,
      name: "Add a picker",
      inputs,
      strategies: SHIPPED_STRATEGIES,
      sources: Rec.fromEntries(Arr.map(Rec.keys(inputs), (key) => [key, "explicit"] as const)),
      explicit,
      login: LOGIN,
      ...extra,
    });

  const forgeAnswered = Effect.fn("test.forgeAnswered")(function* (json: string) {
    const entries = yield* Schema.decodeEffect(
      Schema.fromJsonString(Schema.Record(Schema.String, MrEntry)),
    )(json).pipe(Effect.orDie);
    yield* (yield* MergeRequests).merge(new Map(Rec.toEntries(entries)));
  });

  test("only the workflows that declare a checkout get one of their own", () => {
    expect(mutates("branch")).toBe(true);
    expect(mutates("roaming")).toBe(true);
    expect(mutates("none")).toBe(false);
  });

  test("a roaming workflow owns a checkout but no branch, so none is asked for", () => {
    expect(roams("roaming")).toBe(true);
    expect(roams("branch")).toBe(false);
    expect(roams("none")).toBe(false);

    expect(Rec.keys(branchListed("branch", { plan: "work-source" }))).toEqual(["plan", "branch"]);
    expect(Rec.keys(branchListed("roaming", { repository: "optional" }))).toEqual(["repository"]);
  });

  test("a run described in words branches off the default branch, under the operator's login", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        expect(yield* plan({ plan_kind: "text" })).toEqual({
          branch: `${LOGIN}/add-a-picker`,
          task: "add-a-picker",
          base: "origin/master",
          refused: null,
          source: "from the run name",
        });
      }),
    ));

  test("a generated branch refuses a checkout on neither forge", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitAnswering({
          ...gitAnswers(),
          "remote get-url origin": "git@bitbucket.org:acme/app.git",
        });
        expect((yield* plan({ plan_kind: "text" })).refused).toBe(
          "bitbucket.org is neither GitHub nor GitLab",
        );
      }),
    ));

  test("the login comes from glab where the environment does not name one", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();
        yield* bin.add("glab", `echo '{"username": "kronborg"}'`);

        expect(yield* plan({ plan_kind: "text" }, undefined, { login: null })).toMatchObject({
          branch: "kronborg/add-a-picker",
        });
      }),
    ));

  test("a login nobody can establish is an authentication error, not a branch question", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();
        yield* bin.add("glab", "exit 1");

        const refused = yield* plan({ plan_kind: "text" }, undefined, { login: null });
        expect(refused.branch).toBe("");
        expect(refused.refused).toContain("glab");
      }),
    ));

  const onGithub = () =>
    fakeGitAnswering({ ...gitAnswers(), "remote get-url origin": "git@github.com:acme/app.git" });

  test("on a GitHub checkout the branch is named under GITHUB_ACTOR, else gh's login, never glab's", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* onGithub();
        const glabAsked = `${rig.root}/glab-asked`;
        yield* bin.add("glab", `touch "${glabAsked}"; echo '{"username": "gitlab-me"}'`);
        yield* bin.add("gh", `echo '{"login": "madskronborg"}'`);

        expect(
          yield* plan({ plan_kind: "text" }, undefined, { login: "mk", githubLogin: "actor" }),
        ).toMatchObject({ branch: "actor/add-a-picker" });
        expect(yield* plan({ plan_kind: "text" }, undefined, { login: "mk" })).toMatchObject({
          branch: "madskronborg/add-a-picker",
        });
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(glabAsked)).toBe(false);
      }),
    ));

  test("a GitHub checkout with no login says to log in to gh or set GITHUB_ACTOR", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* onGithub();
        yield* bin.add("gh", "exit 1");
        expect((yield* plan({ plan_kind: "text" }, undefined, { login: null })).refused).toBe(
          "no GitHub login to name a branch under: GITHUB_ACTOR is unset and gh could not say who you are. Log in with `gh auth login`, or set GITHUB_ACTOR.",
        );
      }),
    ));

  test("a generated name git will not have is refused rather than used", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitAnswering(gitAnswers(), { "check-ref-format": "bad ref" });

        const refused = yield* plan({ plan_kind: "text" });
        expect(refused.branch).toBe("");
        expect(refused.refused).toContain(`${LOGIN}/add-a-picker`);
      }),
    ));

  test("an explicit branch beats every inference", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        expect(yield* plan({ plan_kind: "text" }, "hand-picked")).toMatchObject({
          branch: "hand-picked",
        });
      }),
    ));

  test("a review of a branch diff takes its head, and a review of a tree the branch it is on", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("on-this-one", ["their-work"]);

        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "branch:master...their-work",
            target_kind: "branch",
          }),
        ).toMatchObject({ branch: "their-work" });
        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "worktree",
            target_kind: "worktree",
          }),
        ).toMatchObject({ branch: "on-this-one" });
      }),
    ));

  test("a diff target names the branch the run works on", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        expect(
          yield* plan({ plan_kind: "text", target: "branch:master...wide-scope" }),
        ).toMatchObject({ branch: "wide-scope", source: "from target" });
        expect(yield* plan({ plan_kind: "text", target: "branch:wide-scope" })).toMatchObject({
          branch: "wide-scope",
          source: "from target",
        });
      }),
    ));

  test("a target whose head is not a branch name leaves the branch to be worked out", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        expect(yield* plan({ plan_kind: "text", target: "branch:main...HEAD" })).toMatchObject({
          branch: `${LOGIN}/add-a-picker`,
          source: "from the run name",
        });
        expect(yield* plan({ plan_kind: "text", target: "worktree" })).toMatchObject({
          branch: `${LOGIN}/add-a-picker`,
          source: "from the run name",
        });
      }),
    ));

  test("a plan directory names the branch after itself, not after its path", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        expect(
          yield* plan(
            { plan_kind: "plan-dir", plan: "/home/mk/work/gitlab.example.com/tasks/global-board" },
            undefined,
            { name: "home-mk-work-gitlab-example-com-tasks-global-board" },
          ),
        ).toMatchObject({ branch: `${LOGIN}/global-board`, source: "from plan" });
      }),
    ));

  test("the target beats the plan directory, and an explicit branch beats both", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        const inputs = {
          plan_kind: "plan-dir",
          plan: "/tmp/tasks/global-board",
          target: "branch:master...wide-scope",
        };
        expect(yield* plan(inputs)).toMatchObject({ branch: "wide-scope", source: "from target" });
        expect(yield* plan(inputs, "hand-picked")).toMatchObject({
          branch: "hand-picked",
          source: "explicit",
        });
      }),
    ));

  test("a name too long to slug is bounded and made distinct, never asked for", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        // WARNING: every plan under tasks/ slugs to one clipped branch, and the branch keys the worktree, so a clipped name carries what the cap dropped.
        const at = (name: string) => plan({ plan_kind: "text" }, undefined, { name });
        const one = yield* at("/home/mk/work/gitte2/gitlab.cego.dk/tasks/collie-global-board");
        const two = yield* at("/home/mk/work/gitte2/gitlab.cego.dk/tasks/collie-run-board");
        expect(one.refused).toBeNull();
        expect(pipe_(one.branch, Str.startsWith(`${LOGIN}/`))).toBe(true);
        expect(one.branch.length).toBeLessThanOrEqual(64);
        expect(one.branch).not.toBe(two.branch);
        expect(
          (yield* at("/home/mk/work/gitte2/gitlab.cego.dk/tasks/collie-global-board")).branch,
        ).toBe(one.branch);
      }),
    ));

  test("a name with nothing sluggable in it still becomes a legal, distinct branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        const unicode = yield* plan({ plan_kind: "text" }, undefined, { name: "Ærø — 日本語" });
        const nothing = yield* plan({ plan_kind: "text" }, undefined, { name: "???" });
        for (const asked of [unicode, nothing]) {
          expect(asked.refused).toBeNull();
          expect(asked.branch).toMatch(new RegExp(`^${LOGIN}/[a-z0-9][a-z0-9-]*$`));
        }
        expect(unicode.branch).not.toBe(nothing.branch);
      }),
    ));

  test("work whose names differ only in letters a slug cannot spell stays two branches", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        const named = (name: string) => plan({ plan_kind: "text" }, undefined, { name });
        const accented = yield* named("café");
        const plainly = yield* named("caf");
        expect(accented.refused).toBeNull();
        expect(accented.branch).not.toBe(plainly.branch);
        expect((yield* named("Caf")).branch).toBe(plainly.branch);
      }),
    ));

  test("the task a plan agreed on names the branch, not the path Collie chained", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        expect(
          yield* plan(
            {
              plan_kind: "plan-dir",
              plan: `${rig.root}/state/runs/plan-x/plan`,
              task: "global-board",
            },
            undefined,
            {
              name: "Stop asking humans for branch names and audit the rest of the setup",
              sources: { plan: "chained from plan-x", task: "chained from plan-x" },
            },
          ),
        ).toMatchObject({ branch: `${LOGIN}/global-board`, source: "from the task" });
      }),
    ));

  test("a target Collie guessed names no branch; only one a human gave does", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        // WARNING: inference offers branch:<default>...<current>; taking that as the build branch would put the run in the operator's own tree.
        const inputs = { plan_kind: "text", target: "branch:master...foo" };
        expect(
          yield* plan(inputs, undefined, { sources: { target: "current branch" } }),
        ).toMatchObject({ branch: `${LOGIN}/add-a-picker`, source: "from the run name" });
        for (const said of ["explicit", "typed", "asked"]) {
          expect(yield* plan(inputs, undefined, { sources: { target: said } })).toMatchObject({
            branch: "foo",
            source: "from target",
          });
        }
      }),
    ));

  test("two descriptions that start alike are two branches", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        // WARNING: the picker truncates the name to 24 characters, so slugging it could never hit the 40-character cap.
        const first = "Fix the parser so a diff of two refs with no branch works";
        const second = "Fix the parser so a diff of two refs with a different outcome";
        const branches = new Set<string>();
        for (const text of [first, second]) {
          const asked = yield* plan({ plan_kind: "text", plan: text }, undefined, {
            name: "fix-the-parser-so-a-diff",
          });
          expect(asked.refused).toBeNull();
          branches.add(asked.branch);
        }
        expect(branches.size).toBe(2);
        expect(
          yield* plan({ plan_kind: "text", plan: "Add a picker" }, undefined, {
            name: "add-a-picker",
          }),
        ).toMatchObject({ branch: `${LOGIN}/add-a-picker`, source: "from the work" });
        expect(
          yield* plan({ plan_kind: "linear", plan: "ENG-123" }, undefined, { name: "ENG-123" }),
        ).toMatchObject({ branch: `${LOGIN}/eng-123` });
        expect(
          yield* plan(
            { plan_kind: "linear", plan: "https://linear.app/acme/issue/ENG-123/add-a-picker" },
            undefined,
            { name: "ENG-123" },
          ),
        ).toMatchObject({ branch: `${LOGIN}/eng-123` });
        expect(
          yield* plan(
            { plan_kind: "text", plan: `${rig.root}/state/runs/architecture-x/plan` },
            undefined,
            {
              sources: { plan: "chained from architecture-x" },
            },
          ),
        ).toMatchObject({ branch: `${LOGIN}/add-a-picker` });
      }),
    ));

  test("a plan directory Collie itself pointed at names no branch; the run's own name does", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        // WARNING: chained plans share the basename plan, so taking it would put every chained run on one branch and checkout.
        const dir = `${rig.root}/state/runs/plan-add-a-version-flag-20260904/plan`;
        for (const source of ["chained from plan-add-a-version-flag-20260904", "plan run pr-1"]) {
          expect(
            yield* plan({ plan_kind: "plan-dir", plan: dir }, undefined, {
              name: "add-a-version-flag",
              sources: { plan: source },
            }),
          ).toMatchObject({ branch: `${LOGIN}/add-a-version-flag`, source: "from the run name" });
        }

        expect(
          yield* plan({ plan_kind: "plan-dir", plan: "/home/mk/tasks/global-board" }),
        ).toMatchObject({ branch: `${LOGIN}/global-board`, source: "from plan" });
      }),
    ));

  test("a Run's own plan directory typed by hand names no branch either", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();

        expect(
          yield* plan(
            { plan_kind: "plan-dir", plan: `${rig.root}/state/runs/run-x/plan` },
            undefined,
            { name: "add-a-version-flag", sources: { plan: "typed" } },
          ),
        ).toMatchObject({ branch: `${LOGIN}/add-a-version-flag`, source: "from the run name" });
      }),
    ));

  const agentIn = (runId: string, paneId: string) => ({
    role: "implementer",
    agent: `impl-${paneId}`,
    paneId,
    workspaceId: "w1",
    runId,
    workflow: "implement",
    at: "2026-09-14T10:00:00Z",
  });

  const collieWorktree = (
    branch: string,
    opts: {
      workspaceId?: string | null;
      managedBy?: "git" | "herdr";
      panes?: ReadonlyArray<string>;
      workflow?: string;
      at?: string;
      state?: RunFacts["state"];
    } = {},
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const workspaceId = opts.workspaceId === undefined ? "w7" : opts.workspaceId;
      const worktreePath = opts.at ?? join(rig.root, "worktrees", branch);
      yield* fs.makeDirectory(worktreePath, { recursive: true });
      yield* fs.writeFileString(
        `${worktreePath}/.git`,
        `gitdir: ${rig.projectDir}/.git/worktrees/${branch || "roaming"}\n`,
      );
      listedCheckouts.push({ path: worktreePath, branch });
      const madeAt = yield* fs.stat(`${worktreePath}/.git`);
      const run = runFacts({
        id: `run-${branch}`,
        workflow: opts.workflow ?? "implement",
        project: rig.projectDir,
        cwd: worktreePath,
        state: opts.state ?? "succeeded",
        worktree: {
          path: worktreePath,
          branch,
          created_by_collie: true,
          created_branch: false,
          created_on: null,
          managed_by: opts.managedBy ?? "herdr",
          workspace_id: workspaceId,
          made_at: madeAt.mtime.pipe(Option.getOrNull)?.getTime() ?? null,
          root_tab_id: null,
          root_pane_id: null,
        },
      });
      recorded.push(run);
      registered.push(...Arr.map(opts.panes ?? [], (pane) => agentIn(run.id, pane)));
      return worktreePath;
    });

  const settledAnswers = (overrides: Record<string, string> = {}) => ({
    "worktree list --porcelain": porcelain([
      { path: rig.projectDir, branch: "master" },
      ...listedCheckouts,
    ]),
    "status --porcelain": "",
    "rev-parse --abbrev-ref --symbolic-full-name @{u}": "origin/wt",
    "rev-list HEAD --not": "",
    remote: "origin",
    "ls-remote --heads origin": "",
    "worktree remove": "",
    "branch -d": "Deleted branch.",
    ...overrides,
  });

  const settledGit = (
    overrides: Record<string, string> = {},
    refusals: Record<string, string> = {},
    warning = "",
  ) => fakeGitAnswering(settledAnswers(overrides), refusals, {}, warning);

  const mergedMr = (head?: string) =>
    Effect.sync(() => {
      const landed = { why: "merged in !14", heads: head === undefined ? [] : [head] };
      settling = {
        ...settling,
        landedOn: new Map(
          Arr.map(recorded, (run) => [onBranch(run.project, run.worktree?.branch ?? ""), landed]),
        ),
      };
    });

  const prune = () =>
    pruneWorktrees({
      herdr: new Herdr(rig.pluginEnv()),
      stateDir: rig.stateDir,
      runs: recorded,
      registered,
      cwd: rig.projectDir,
      settling,
    });

  test("a settled worktree is removed, and the board says why", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();

        expect(yield* prune()).toEqual(["♻ removed wt · merged in !14"]);
        expect(yield* askedIn()).toContainEqual({
          cwd: rig.projectDir,
          command: `worktree remove -- ${listedCheckouts[0]!.path}`,
        });
        expect(yield* asked()).not.toContain(`worktree remove --force ${listedCheckouts[0]!.path}`);
      }),
    ));

  test("a settled worktree whose git warns on stderr is still removed", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* settledGit({}, {}, "warning: something git wants said");
        yield* mergedMr();

        expect(yield* prune()).toEqual(["♻ removed wt · merged in !14"]);
      }),
    ));

  test("a Renovate Run's detached checkout is pruned by the same sweep, with no branch to delete", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = join(rig.root, "worktrees", "project", "roaming");
        yield* collieWorktree("", {
          workflow: "renovate",
          at,
          managedBy: "git",
          workspaceId: null,
        });
        yield* settledGit({
          "rev-parse --abbrev-ref --symbolic-full-name @{u}": "",
          "rev-list HEAD --not": "",
        });

        expect(yield* prune()).toEqual([
          "♻ removed roaming · its Run is over and it holds nothing",
        ]);
        expect(yield* asked()).toContain(`worktree remove -- ${at}`);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("branch -d"))),
        ).toBe(false);
      }),
    ));

  test("a failed Run's clean roaming checkout is pruned, failed Runs inside it or not", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = join(rig.root, "worktrees", "project", "roaming");
        yield* collieWorktree("", {
          workflow: "self-improve",
          at,
          managedBy: "git",
          workspaceId: null,
          state: "failed",
          panes: ["1-5"],
        });
        recorded.push(
          runFacts({ id: "run-improvement", workflow: "plan", cwd: at, state: "failed" }),
        );
        registered.push(agentIn("run-improvement", "1-6"));
        yield* liveAgent("1-5", at);
        yield* liveAgent("1-6", at);
        yield* settledGit({ "rev-parse --abbrev-ref --symbolic-full-name @{u}": "" });

        expect(yield* prune()).toEqual([
          "♻ removed roaming · its Run is over and it holds nothing",
        ]);
      }),
    ));

  test("a stopped review keeps its pinned checkout so its interrupted round can resume", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = join(rig.root, "worktrees", "project", reviewingDir("r-follow"));
        yield* collieWorktree("", {
          workflow: "review",
          at,
          managedBy: "git",
          workspaceId: null,
          state: "stopped",
        });
        yield* settledGit({ "rev-parse --abbrev-ref --symbolic-full-name @{u}": "" });

        expect(yield* prune()).toEqual([
          `kept ${reviewingDir("r-follow")} · a stopped run can resume in it`,
        ]);
        expect(yield* asked()).not.toContain(`worktree remove ${at}`);
      }),
    ));

  test("a failed Run's roaming checkout is kept while one of its agents still works", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = join(rig.root, "worktrees", "project", "roaming");
        yield* collieWorktree("", {
          workflow: "self-improve",
          at,
          managedBy: "git",
          workspaceId: null,
          state: "failed",
          panes: ["1-5"],
        });
        yield* liveAgent("1-5", at, "working");
        yield* settledGit({ "rev-parse --abbrev-ref --symbolic-full-name @{u}": "" });

        expect(yield* prune()).toEqual(["kept roaming · an agent is working in it"]);
      }),
    ));

  test("a failed Run's roaming checkout is kept while a Run still works in it", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = join(rig.root, "worktrees", "project", "roaming");
        yield* collieWorktree("", {
          workflow: "self-improve",
          at,
          managedBy: "git",
          workspaceId: null,
          state: "failed",
        });
        recorded.push(
          runFacts({ id: "run-improvement", workflow: "plan", cwd: at, state: "running" }),
        );
        yield* settledGit({ "rev-parse --abbrev-ref --symbolic-full-name @{u}": "" });

        expect(yield* prune()).toEqual(["kept roaming · a run is still working in it"]);
      }),
    ));

  test("a Renovate checkout with work still in it is kept, like any other", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = join(rig.root, "worktrees", "project", "roaming");
        yield* collieWorktree("", {
          workflow: "renovate",
          at,
          managedBy: "git",
          workspaceId: null,
        });
        yield* settledGit({ "status --porcelain": " M package.json" });

        expect(yield* prune()).toEqual(["kept roaming · uncommitted changes"]);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(false);
      }),
    ));

  test("uncommitted work keeps a worktree, and so does anything unpushed", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* mergedMr();
        yield* settledGit({ "status --porcelain": " M src/main.ts" });

        expect(yield* prune()).toEqual(["kept wt · uncommitted changes"]);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(false);
      }),
    ));

  test("a branch with commits the remote has not seen keeps its worktree", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* mergedMr();
        yield* settledGit({ "rev-list HEAD --not": String.raw`a1\nb2` });

        expect(yield* prune()).toEqual(["kept wt · 2 commit(s) on no remote"]);
      }),
    ));

  test("with no upstream, commits no remote has keep the checkout", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* mergedMr();
        yield* settledGit({
          "rev-parse --abbrev-ref --symbolic-full-name @{u}": "",
          "rev-list HEAD --not": "a1",
        });

        expect(yield* prune()).toEqual(["kept wt · 1 commit(s) on no remote"]);
        expect(Arr.map(yield* askedIn(), (asked) => asked.command)).toContain(
          "rev-list HEAD --not --remotes",
        );
      }),
    ));

  test("a worktree an agent is working in keeps it", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();
        yield* liveAgent("1-9", worktreePath);

        expect(yield* prune()).toEqual(["kept wt · an agent is working in it"]);
      }),
    ));

  test("a worktree an unlisted agent server may write in is kept", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();
        const fs = yield* FileSystem.FileSystem;
        const dir = `${rig.stateDir}/compaction/r1-implementer`;
        yield* fs.makeDirectory(dir, { recursive: true });
        const record = {
          agent: "r1-implementer",
          harness: "codex",
          cwd: worktreePath,
          dir,
          endpoint: "ws://127.0.0.1:1",
          pid: process.pid,
          command: null,
          started: null,
          attempt: null,
          stop: null,
        };
        yield* fs.writeFileString(`${dir}/control.json`, asJson(record));

        expect(yield* prune()).toEqual([
          "kept wt · r1-implementer's server may still be writing in it",
        ]);
      }),
    ));

  test("a worktree a failed stop left a process of its agent's server in keeps it, its server gone", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();
        const fs = yield* FileSystem.FileSystem;
        const dir = `${rig.stateDir}/compaction/r1-implementer`;
        yield* fs.makeDirectory(dir, { recursive: true });
        const survivor = (yield* processOf(process.pid))!;
        yield* fs.writeFileString(
          `${dir}/control.json`,
          asJson({
            agent: "r1-implementer",
            harness: "codex",
            cwd: worktreePath,
            dir,
            endpoint: "ws://127.0.0.1:1",
            pid: 4_194_303,
            command: "codex app-server",
            started: "0",
            attempt: null,
            stop: {
              state: "acknowledged",
              at: 0,
              turns: [],
              reason: "its server exited, but a process of its session is still running",
              left: [{ pid: survivor.pid, started: survivor.started }],
            },
          }),
        );

        expect(yield* prune()).toEqual([
          "kept wt · r1-implementer's server may still be writing in it",
        ]);
      }),
    ));

  test("an open merge request keeps the worktree it was built in", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* settledGit();
        settling = { ...settling, openOn: new Map([[onBranch(rig.projectDir, "wt"), "!14"]]) };

        expect(yield* prune()).toEqual(["kept wt · !14 is still open"]);
      }),
    ));

  test("with no merge request, a branch still on the remote keeps its worktree", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* bin.add("glab", `exit 1`);
        yield* settledGit({ "ls-remote --heads origin": "deadbeef refs/heads/wt" });

        expect(yield* prune()).toEqual(["kept wt · still on the remote"]);
      }),
    ));

  test("a worktree Collie did not create is never touched, settled or not", () =>
    runOnPath(
      Effect.gen(function* () {
        listedCheckouts.push({ branch: "by-hand", path: join(rig.root, "elsewhere") });
        yield* settledGit();
        yield* mergedMr();

        expect(yield* prune()).toEqual([]);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(false);
      }),
    ));

  test("a worktree is not re-checked on every refresh", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* mergedMr();
        yield* settledGit({ "status --porcelain": " M src/main.ts" });

        expect(yield* prune()).toEqual(["kept wt · uncommitted changes"]);
        const before = Arr.filter(
          yield* asked(),
          (command) => command !== "worktree list --porcelain",
        );
        expect(before.length).toBeGreaterThan(0);
        expect(yield* prune()).toEqual(["kept wt · uncommitted changes"]);
        expect(
          Arr.filter(yield* asked(), (command) => command !== "worktree list --porcelain"),
        ).toEqual(before);
      }),
    ));

  test("a settled git checkout ends its idle agents and leaves agents outside it alone", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt", {
          managedBy: "git",
          workspaceId: null,
          panes: ["1-5", "1-6"],
        });
        yield* liveAgent("1-5", `${worktreePath}/src`);
        yield* liveAgent("1-6", rig.projectDir);
        yield* settledGit();
        yield* mergedMr();

        expect(yield* prune()).toEqual(["♻ removed wt · merged in !14"]);
        expect(yield* askedIn()).toContainEqual({
          cwd: rig.projectDir,
          command: `worktree remove -- ${worktreePath}`,
        });
        expect(yield* asked()).toContain("branch -d -- wt");

        expect(yield* killedTerminals()).toEqual([registered[0]!.paneId]);
      }),
    ));

  test("git's refusal to remove a checkout keeps it, in git's own words", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt", {
          managedBy: "git",
          workspaceId: null,
          panes: ["1-5"],
        });
        yield* liveAgent("1-5", worktreePath);
        yield* settledGit(
          {},
          { "worktree remove": `fatal: ${worktreePath} contains modified files` },
        );
        yield* mergedMr();

        expect(yield* prune()).toEqual([
          `kept wt · fatal: ${worktreePath} contains modified files`,
        ]);
        expect(yield* asked()).not.toContain("branch -d -- wt");
        expect(yield* rig.cmds()).not.toContain("terminal.kill");
      }),
    ));

  test("a historical Herdr checkout is removed with git without reopening its old workspace", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = yield* collieWorktree("wt", { managedBy: "herdr", workspaceId: "w7" });
        yield* settledGit();
        yield* mergedMr();

        expect(yield* prune()).toEqual(["♻ removed wt · merged in !14"]);
        expect(yield* asked()).toContain(`worktree remove -- ${at}`);
        expect(yield* asked()).toContain("branch -d -- wt");
      }),
    ));

  test("a core terminal that cannot be killed is reported after its checkout is removed", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = yield* collieWorktree("wt", { panes: ["1-5"] });
        const terminalId = yield* liveAgent("1-5", at);
        yield* settledGit();
        yield* mergedMr();
        class RefusingCore extends Herdr {
          override terminalKill() {
            return Effect.fail(new HerdrError({ message: "core unavailable", detail: "" }));
          }
        }
        expect(
          yield* pruneWorktrees({
            herdr: new RefusingCore(rig.pluginEnv()),
            stateDir: rig.stateDir,
            runs: recorded,
            registered,
            cwd: rig.projectDir,
            settling,
          }),
        ).toEqual(["♻ removed wt · merged in !14 · 1 agent(s) left running"]);
        expect(yield* asked()).toContain(`worktree remove -- ${at}`);
        expect(
          Arr.map(yield* new Herdr(rig.pluginEnv()).agentList(), (agent) => agent.terminalId),
        ).toContain(terminalId);
      }),
    ));

  test("a run starting in a checkout keeps it; its own board may still remove it", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();
        const herdr = new Herdr(rig.pluginEnv());

        expect(
          yield* pruneWorktrees({
            herdr,
            stateDir: rig.stateDir,
            runs: recorded,
            registered,
            cwd: worktreePath,
            keep: worktreePath,
            settling,
          }),
        ).toEqual(["kept wt · a run is starting in it"]);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(false);

        expect(
          yield* pruneWorktrees({
            herdr,
            stateDir: rig.stateDir,
            runs: recorded,
            registered,
            cwd: worktreePath,
            now: (yield* Clock.currentTimeMillis) + 10 * 60_000,
            settling,
          }),
        ).toEqual(["♻ removed wt · merged in !14"]);
      }),
    ));

  test("a core that will not list agents judges nothing, and says so", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();
        // WARNING: a live agent's pane is the one condition nothing else establishes, so a herdr that cannot be asked must not read as none.
        const herdr = new UnreadableCore(rig.pluginEnv());

        expect(
          yield* pruneWorktrees({
            herdr,
            stateDir: rig.stateDir,
            runs: recorded,
            registered,
            cwd: rig.projectDir,
            settling,
          }),
        ).toEqual(["kept wt · could not ask core what is live"]);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(false);

        const herdrAgain = new Herdr(rig.pluginEnv());
        expect(
          yield* pruneWorktrees({
            herdr: herdrAgain,
            stateDir: rig.stateDir,
            runs: recorded,
            registered,
            cwd: rig.projectDir,
            settling,
          }),
        ).toEqual(["♻ removed wt · merged in !14"]);
      }),
    ));

  test("a run still going keeps its checkout, whether or not an agent is in it", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        recorded = Arr.map(recorded, (run) => ({ ...run, state: "running" as const }));
        yield* settledGit();
        yield* mergedMr();

        expect(
          yield* pruneWorktrees({
            herdr: new Herdr(rig.pluginEnv()),
            stateDir: rig.stateDir,
            runs: recorded,
            registered,
            cwd: rig.projectDir,
            settling,
          }),
        ).toEqual(["kept wt · a run is still working in it"]);
      }),
    ));

  test("a review of a merge request whose branch is only on the remote is cut from it", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser"]);
        yield* bin.add("glab", `echo '{"source_branch": "fix-the-parser"}'`);

        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "mr:gitlab.example.com/acme/app!42",
            target_kind: "mr",
          }),
        ).toEqual({
          branch: "fix-the-parser",
          task: "fix-the-parser",
          base: "origin/fix-the-parser",
          refused: null,
          source: "from the reviewed branch",
        });
      }),
    ));

  test("a review of a pull request is fixed on its head branch, read through gh", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitAnswering({
          ...gitAnswers("somewhere-else", ["fix-the-parser"]),
          "remote get-url origin": "git@github.com:acme/app.git",
        });
        yield* forgeOnPath(bin, "github", {
          installed: true,
          loggedIn: ["github.com"],
          login: "tester",
          mrs: [
            {
              project: "github.com/acme/app",
              iid: "30",
              state: "open",
              sourceBranch: "fix-the-parser",
            },
          ],
        });
        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "mr:github.com/acme/app#30",
            target_kind: "mr",
          }),
        ).toMatchObject({ branch: "fix-the-parser", source: "from the reviewed branch" });
        expect(
          (yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "mr:github.com/cego/collie#30",
            target_kind: "mr",
          })).refused,
        ).toBe(
          "cego/collie#30 is in github.com/cego/collie, and this is a checkout of github.com/acme/app",
        );
      }),
    ));

  const MR_42 = "https://gitlab.example.com/acme/app/-/merge_requests/42";

  const gitlabMrs = (mr: Partial<FakeMr> = {}, ...others: Array<FakeMr>) =>
    forgeOnPath(bin, "gitlab", {
      installed: true,
      loggedIn: ["gitlab.example.com"],
      login: LOGIN,
      mrs: [
        {
          project: "gitlab.example.com/acme/app",
          iid: "42",
          state: "open",
          sourceBranch: "fix-the-parser",
          ...mr,
        },
        ...others,
      ],
    });

  test("work that names an open merge request of this project is built on its branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser"]);
        yield* gitlabMrs();

        expect(
          yield* plan({ plan: `The pipeline on ${MR_42} fails; fix it.`, plan_kind: "text" }),
        ).toEqual({
          branch: "fix-the-parser",
          task: "fix-the-parser",
          base: "origin/fix-the-parser",
          refused: null,
          source: "from the merge request",
        });
      }),
    ));

  test("work that is only a reference to a merge request of this checkout is built on its branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser"]);
        yield* gitlabMrs();

        expect(yield* plan({ plan: " !42 ", plan_kind: "text" })).toEqual({
          branch: "fix-the-parser",
          task: "fix-the-parser",
          base: "origin/fix-the-parser",
          refused: null,
          source: "from the merge request",
        });
      }),
    ));

  const githubPull = (pull: Partial<FakeMr> = {}) =>
    Effect.gen(function* () {
      yield* fakeGitAnswering({
        ...gitAnswers("somewhere-else", ["fix-the-parser"]),
        "remote get-url origin": "git@github.com:acme/app.git",
      });
      yield* forgeOnPath(bin, "github", {
        installed: true,
        loggedIn: ["github.com"],
        login: LOGIN,
        mrs: [
          {
            project: "github.com/acme/app",
            iid: "30",
            state: "open",
            sourceBranch: "fix-the-parser",
            ...pull,
          },
        ],
      });
    });

  test("work that names a pull request is built on its head branch, read through gh", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* githubPull();

        expect(
          yield* plan({ plan: "Fix (https://github.com/acme/app/pull/30).", plan_kind: "text" }),
        ).toMatchObject({
          branch: "fix-the-parser",
          base: "origin/fix-the-parser",
          refused: null,
          source: "from the merge request",
        });
      }),
    ));

  test("a fork's pull request named as the work is refused, not given a fresh branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* githubPull({ fork: true });

        expect(
          yield* plan({ plan: "https://github.com/acme/app/pull/30", plan_kind: "text" }),
        ).toMatchObject({
          branch: "",
          refused: "acme/app#30 comes from a fork, so its branch is not in this checkout",
        });
      }),
    ));

  const fresh = (source: BranchSource) => ({
    branch: expect.stringMatching(new RegExp(`^${LOGIN}/`)),
    base: "origin/master",
    refused: null,
    source,
  });

  test("a merged merge request the work names is context, so the work gets a fresh branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser"]);
        yield* gitlabMrs({ state: "merged" });

        expect(
          yield* plan({ plan: `Do for the lexer what ${MR_42} did.`, plan_kind: "text" }),
        ).toMatchObject(fresh("from the work"));
      }),
    ));

  test("an open merge request of another project the work names gets it a fresh branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser"]);
        yield* gitlabMrs({ project: "gitlab.example.com/acme/lib" });

        expect(
          yield* plan({
            plan: "Adopt https://gitlab.example.com/acme/lib/-/merge_requests/42 here.",
            plan_kind: "text",
          }),
        ).toMatchObject(fresh("from the work"));
      }),
    ));

  test("work naming two open merge requests is about neither's branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser", "fix-the-lexer"]);
        yield* gitlabMrs(
          {},
          {
            project: "gitlab.example.com/acme/app",
            iid: "43",
            state: "open",
            sourceBranch: "fix-the-lexer",
          },
        );

        expect(
          yield* plan({
            plan: `Merge ${MR_42} into https://gitlab.example.com/acme/app/-/merge_requests/43`,
            plan_kind: "text",
          }),
        ).toMatchObject(fresh("from the work"));
      }),
    ));

  test("work that opens with one merge request's link and names another is about neither", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser", "fix-the-lexer"]);
        yield* gitlabMrs(
          {},
          {
            project: "gitlab.example.com/acme/app",
            iid: "43",
            state: "open",
            sourceBranch: "fix-the-lexer",
          },
        );

        for (const link of [`${MR_42}/diffs`, `${MR_42}?tab=pipelines`, `${MR_42}#note_1`]) {
          expect(
            yield* plan({
              plan: `${link} compared with https://gitlab.example.com/acme/app/-/merge_requests/43`,
              plan_kind: "text",
            }),
          ).toMatchObject(fresh("from the work"));
        }
      }),
    ));

  test("merge request URLs with no space between them are still two URLs", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser", "fix-the-lexer"]);
        yield* gitlabMrs(
          {},
          {
            project: "gitlab.example.com/acme/app",
            iid: "43",
            state: "open",
            sourceBranch: "fix-the-lexer",
          },
        );
        const MR_43 = "https://gitlab.example.com/acme/app/-/merge_requests/43";

        for (const work of [
          `Compare <${MR_42}/diffs>,<${MR_43}>`,
          `${MR_42},${MR_43}`,
          `${MR_42}?tab=pipelines,${MR_43}`,
          `See [${MR_42}](${MR_42})`,
        ]) {
          expect(yield* plan({ plan: work, plan_kind: "text" })).toMatchObject(
            fresh("from the work"),
          );
        }
      }),
    ));

  test("a URL that only ends like a merge request's names none", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser"]);
        yield* gitlabMrs();
        for (const work of [`${MR_42}x`, `Fix ${MR_42}-old.`]) {
          expect(yield* plan({ plan: work, plan_kind: "text" })).toMatchObject(
            fresh("from the work"),
          );
        }
      }),
    ));

  test("a URL that only starts or ends like a pull request's names none", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* githubPull();
        for (const work of [
          "https://github.com/acme/app/pull/30x",
          "Fix https://notgithub.com/acme/app/pull/30 now",
        ]) {
          expect(yield* plan({ plan: work, plan_kind: "text" })).toMatchObject(
            fresh("from the work"),
          );
        }
      }),
    ));

  test("a longer URL that holds a merge request's path names none", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser"]);
        yield* gitlabMrs();
        expect(yield* plan({ plan: `${MR_42}.json`, plan_kind: "text" })).toMatchObject(
          fresh("from the work"),
        );
      }),
    ));

  test("a longer URL that holds a pull request's path names none", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* githubPull();
        for (const work of [
          "https://github.com/acme/app/pull/30.json",
          "https://docs.example.com/github.com/acme/app/pull/30",
          "Read https://example.org/github.com/acme/app/pull/30 first",
          "https://docs.example.com/(github.com/acme/app/pull/30)",
          "Fix https://docs.example.com/r?to=https://github.com/acme/app/pull/30",
        ]) {
          expect(yield* plan({ plan: work, plan_kind: "text" })).toMatchObject(
            fresh("from the work"),
          );
        }
      }),
    ));

  test("a merge request URL set off by brackets or punctuation is still read", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser"]);
        yield* gitlabMrs();
        for (const work of [`Fix <${MR_42}>.`, `Fix [the parser](${MR_42}/diffs)!`, `"${MR_42}"`]) {
          expect(yield* plan({ plan: work, plan_kind: "text" })).toMatchObject({
            branch: "fix-the-parser",
            source: "from the merge request",
          });
        }
      }),
    ));

  test("work giving one merge request's URL twice holds two URLs, so it gets a fresh branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser"]);
        yield* gitlabMrs();

        expect(
          yield* plan({ plan: `Compare ${MR_42} with ${MR_42}`, plan_kind: "text" }),
        ).toMatchObject(fresh("from the work"));
      }),
    ));

  test("work Collie inferred never moves a Run onto the branch of a merge request it names", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser"]);
        yield* gitlabMrs();

        expect(
          yield* plan({ plan: MR_42, plan_kind: "text" }, undefined, {
            sources: { plan: "branch somewhere-else", plan_kind: "branch somewhere-else" },
          }),
        ).toMatchObject(fresh("from the run name"));
      }),
    ));

  test("--input branch= beats work that names an open merge request", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("somewhere-else", ["fix-the-parser"]);
        yield* gitlabMrs();

        expect(yield* plan({ plan: MR_42, plan_kind: "text" }, "mine")).toMatchObject({
          branch: "mine",
          source: "explicit",
        });
      }),
    ));

  test("a review whose target nobody normalised is refused, not fixed on the caller's branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("someone-elses-branch", []);
        yield* bin.add("glab", `echo '{"source_branch": "fix-the-parser"}'`);

        const raw = yield* plan({
          plan: "/runs/review-1",
          plan_kind: "review",
          target: "https://gitlab.example.com/acme/app/-/merge_requests/42",
        });
        expect(raw.branch).toBe("");
        expect(raw.refused).toContain("not a target Collie can find a branch for");

        const none = yield* plan({ plan: "/runs/review-1", plan_kind: "review" });
        expect(none.branch).toBe("");
        expect(none.refused).toContain("names no target");
      }),
    ));

  test("a mutating run makes its checkout with git and stays in the workspace it started in", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }]);

        const checkout = yield* checkoutFor(new Herdr(rig.pluginEnv()), {
          stateDir: rig.stateDir,
          cwd: rig.projectDir,
          workflow: "implement",
          checkout: "branch",
          name: "Add a picker",
          login: LOGIN,
          inputs: { plan_kind: "text" },
          workspaceId: "wTasks",
          workspaceLabel: "Tasks",
        });

        const at = join(rig.root, ".collie", "worktrees", "project", LOGIN, "add-a-picker");
        expect(checkout).toMatchObject({
          cwd: at,
          workspaceId: "wTasks",
          workspaceLabel: "Tasks",
          refused: null,
        });
        expect(checkout.worktree).toEqual({
          path: at,
          branch: `${LOGIN}/add-a-picker`,
          managed_by: "git",
          workspace_id: null,
          created_by_collie: true,
          created_branch: false,
          created_on: null,
          made_at: expect.any(Number),
          root_tab_id: null,
          root_pane_id: null,
        });
        expect(yield* askedIn()).toContainEqual({
          cwd: rig.projectDir,
          command: `worktree add -- ${at} ${LOGIN}/add-a-picker`,
        });
        expect(yield* rig.cmds()).toEqual([]);
      }),
    ));

  test("a workspace whose own directory is not a checkout still gets its run a worktree", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }]);
        // WARNING: COLLIE_CWD names the repository and beats the workspace's inferred directory.
        const env = rig.pluginEnv({ COLLIE_CWD: rig.projectDir });
        expect(env.cwd).toBe(rig.projectDir);

        const checkout = yield* checkoutFor(new Herdr(env), {
          stateDir: rig.stateDir,
          cwd: env.cwd,
          workflow: "implement",
          checkout: "branch",
          name: "Add a picker",
          login: LOGIN,
          inputs: { plan_kind: "text" },
          workspaceId: "wTasks",
          workspaceLabel: "Tasks",
        });

        expect(checkout).toMatchObject({
          cwd: join(rig.root, ".collie", "worktrees", "project", LOGIN, "add-a-picker"),
          workspaceId: "wTasks",
          refused: null,
        });
      }),
    ));

  test("a branch with a slash in it nests, and never collides with the dashed name", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }]);
        const ask = (branch: string) =>
          checkoutFor(new Herdr(rig.pluginEnv()), {
            stateDir: rig.stateDir,
            cwd: rig.projectDir,
            workflow: "implement",
            checkout: "branch",
            name: "Add a picker",
            login: LOGIN,
            inputs: { plan_kind: "text" },
            explicit: branch,
          });

        const nested = yield* ask("feature/foo");
        const dashed = yield* ask("feature-foo");

        const worktrees = join(rig.root, ".collie", "worktrees", "project");
        expect(nested.cwd).toBe(join(worktrees, "feature", "foo"));
        expect(dashed.cwd).toBe(join(worktrees, "feature-foo"));
        // WARNING: two branches are two checkouts; sharing a destination is one step from sharing an index.
        expect(nested.cwd).not.toBe(dashed.cwd);
      }),
    ));

  const configured = (settings: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(rig.userDir, { recursive: true });
      yield* fs.writeFileString(join(rig.userDir, "config.json"), `{ ${settings} }`);
    });

  const addAPicker = () =>
    checkoutFor(new Herdr(rig.pluginEnv()), {
      stateDir: rig.stateDir,
      cwd: rig.projectDir,
      workflow: "implement",
      checkout: "branch",
      name: "Add a picker",
      login: LOGIN,
      inputs: { plan_kind: "text" },
    });

  test("with no setting, a checkout goes under ~/.collie/worktrees, by repository and branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }]);
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(join(rig.root, ".config", "herdr"), { recursive: true });
        yield* fs.writeFileString(
          join(rig.root, ".config", "herdr", "config.toml"),
          `[worktrees]\ndirectory = "${join(rig.root, "herdrs")}"\n`,
        );

        const checkout = yield* addAPicker();

        expect(checkout.cwd).toBe(
          join(rig.root, ".collie", "worktrees", "project", LOGIN, "add-a-picker"),
        );
      }),
    ));

  test("the worktrees_directory setting says where a checkout goes, ~ being home", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }]);
        yield* configured(`"worktrees_directory": "~/elsewhere"`);

        const checkout = yield* addAPicker();

        expect(checkout.cwd).toBe(join(rig.root, "elsewhere", "project", LOGIN, "add-a-picker"));
      }),
    ));

  test("a branch checked out under ~/.herdr/worktrees is reused in place", () =>
    runOnPath(
      Effect.gen(function* () {
        const existing = join(rig.root, ".herdr", "worktrees", "project", LOGIN, "add-a-picker");
        yield* fakeGitWithCheckouts([
          { path: rig.projectDir, branch: "master" },
          { path: existing, branch: `${LOGIN}/add-a-picker` },
        ]);

        const checkout = yield* addAPicker();

        expect(checkout.refused).toBeNull();
        expect(checkout.cwd).toBe(existing);
        expect(checkout.worktree).toMatchObject({ managed_by: "git", created_by_collie: false });
        expect(checkout.workspaceId).toBeNull();
        const git = yield* asked();
        expect(Arr.filter(git, (one) => pipe_(one, Str.startsWith("worktree add")))).toEqual([]);
        expect(Arr.filter(git, (one) => pipe_(one, Str.startsWith("worktree move")))).toEqual([]);
        expect(yield* rig.cmds()).toEqual([]);
      }),
    ));

  test("a Run gets its checkout through git without calling Herdr", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }]);

        const checkout = yield* addAPicker();

        const at = join(rig.root, ".collie", "worktrees", "project", LOGIN, "add-a-picker");
        expect(checkout.cwd).toBe(at);
        expect(checkout.worktree).toMatchObject({ managed_by: "git", created_by_collie: true });
        expect(yield* asked()).toContain(`worktree add -- ${at} ${LOGIN}/add-a-picker`);
        expect(yield* rig.cmds()).toEqual([]);
      }),
    ));

  test("the checkout a branch already has is reused, never added twice", () =>
    runOnPath(
      Effect.gen(function* () {
        const existing = join(rig.root, "somewhere", "add-a-picker");
        yield* fakeGitWithCheckouts([
          { path: rig.projectDir, branch: "master" },
          { path: existing, branch: `${LOGIN}/add-a-picker` },
        ]);

        const checkout = yield* checkoutFor(new Herdr(rig.pluginEnv()), {
          stateDir: rig.stateDir,
          cwd: rig.projectDir,
          workflow: "implement",
          checkout: "branch",
          name: "Add a picker",
          login: LOGIN,
          inputs: { plan_kind: "text" },
          workspaceId: "wTasks",
        });

        expect(checkout.cwd).toBe(existing);
        expect(checkout.worktree).toMatchObject({
          created_by_collie: false,
          created_branch: false,
          managed_by: "git",
        });
        expect(yield* asked()).not.toContain(`worktree add ${existing}`);
      }),
    ));

  test("a branch neither local nor on origin is one the Run created, and one origin has is not", () =>
    runOnPath(
      Effect.gen(function* () {
        const branch = `${LOGIN}/add-a-picker`;
        const place = (remote: string) =>
          Effect.gen(function* () {
            yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }], {
              scripts: { [`ls-remote --exit-code --heads origin refs/heads/${branch}`]: remote },
            });
            return yield* checkoutFor(new Herdr(rig.pluginEnv()), {
              stateDir: rig.stateDir,
              cwd: rig.projectDir,
              workflow: "implement",
              checkout: "branch",
              name: "Add a picker",
              login: LOGIN,
              inputs: { plan_kind: "text" },
              workspaceId: "wTasks",
            });
          });

        expect((yield* place("exit 2")).worktree).toMatchObject({
          created_branch: true,
          created_on: "git@gitlab.example.com:acme/app.git",
        });
        expect(
          (yield* place(`printf 'deadbeef\\trefs/heads/${branch}\\n'`)).worktree,
        ).toMatchObject({
          created_branch: false,
          created_on: null,
        });
      }),
    ));

  test("a checkout git will not add is a run that does not start", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }], {
          refusals: { "worktree add": "fatal: could not create leading directories" },
        });

        const checkout = yield* checkoutFor(new Herdr(rig.pluginEnv()), {
          stateDir: rig.stateDir,
          cwd: rig.projectDir,
          workflow: "implement",
          checkout: "branch",
          name: "Add a picker",
          login: LOGIN,
          inputs: { plan_kind: "text" },
          workspaceId: "wTasks",
        });

        expect(checkout.refused).toBe(
          `no worktree for ${LOGIN}/add-a-picker: fatal: could not create leading directories`,
        );
        expect(checkout.worktree).toBe(null);
        expect(checkout.cwd).toBe(rig.projectDir);
      }),
    ));

  test("a checkout Collie cannot be given is a run that does not start", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();
        const herdr = new Herdr(rig.pluginEnv());

        const checkout = yield* checkoutFor(herdr, {
          stateDir: rig.stateDir,
          cwd: rig.projectDir,
          workflow: "implement",
          checkout: "branch",
          name: "Add a picker",
          login: LOGIN,
          inputs: { plan_kind: "text" },
          workspaceId: "wT",
        });

        expect(checkout.refused).toContain(`no worktree for ${LOGIN}/add-a-picker`);
        expect(checkout.worktree).toBe(null);
        expect(checkout.cwd).toBe(rig.projectDir);
      }),
    ));

  const renovateCheckout = (inputs: Record<string, string> = {}, cwd = rig.projectDir) =>
    checkoutFor(new Herdr(rig.pluginEnv()), {
      cwd,
      stateDir: rig.stateDir,
      workflow: "renovate",
      checkout: "roaming",
      name: "Renovate spilnu",
      inputs,
      strategies: SHIPPED_STRATEGIES,
      workspaceId: "wTasks",
      workspaceLabel: "Tasks",
      recordedBy: (at) =>
        Effect.sync(() => {
          const run = Option.getOrUndefined(
            Arr.findFirst(recorded, (one) => one.worktree?.path === at),
          );
          if (run === undefined) {
            return null;
          }
          const release = Effect.sync(() => {
            releases += 1;
            return releasedAs;
          });
          return { run: run.id, worktree: run.worktree, live: Effect.sync(() => liveAs), release };
        }),
      claimed: (worktree) =>
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.exists(destinationLock(rig.stateDir, worktree.path))),
          Effect.orElseSucceed(() => false),
          Effect.map((locked) => {
            claims.push({ path: worktree.path, locked });
          }),
          Effect.provide(BunServices.layer),
        ),
    });

  test("a roaming Run's repository is cloned through its URL's forge, and one on neither is refused", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitAnswering(
          { ...gitAnswers(), "worktree list --porcelain": porcelain([]), config: "" },
          {},
          { clone: 'mkdir -p "$4/.git"' },
        );
        const forge = (name: "gitlab" | "github") =>
          forgeOnPath(bin, name, {
            installed: true,
            loggedIn: [name === "gitlab" ? "gitlab.example.com" : "github.com"],
            login: "tester",
            mrs: [],
          });
        const github = yield* forge("github");
        yield* forge("gitlab");

        const fromGithub = yield* renovateCheckout({ repository: "https://github.com/acme/app" });
        expect(fromGithub.refused ?? "").not.toContain("could not clone");
        expect((yield* github.model()).cloned).toEqual([
          expect.stringMatching(/^github\.com\/acme\/app \/.*renovate-repositories\//),
        ]);

        const fromGitlab = yield* renovateCheckout({
          repository: "https://gitlab.example.com/acme/app",
        });
        expect(fromGitlab.refused ?? "").not.toContain("could not clone");
        expect(
          Arr.some(yield* asked(), (c) =>
            pipe_(c, Str.startsWith("clone --quiet https://gitlab.example.com/acme/app.git")),
          ),
        ).toBe(true);

        expect(
          (yield* renovateCheckout({ repository: "https://bitbucket.org/acme/app" })).refused,
        ).toBe("bitbucket.org is neither GitHub nor GitLab");
      }),
    ));

  test("a clone made before Collie kept its credentials gets the helper on its next use", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const url = "https://gitlab.example.com/acme/old";
        const source = join(rig.stateDir, "renovate-repositories", Bun.hash(url).toString(16));
        yield* fs.makeDirectory(join(source, ".git"), { recursive: true });
        yield* fakeGitAnswering(
          {
            ...gitAnswers(),
            "worktree list --porcelain": porcelain([{ path: source, branch: "master" }]),
            config: "",
          },
          {},
          {
            "worktree add": String.raw`for a in "$@"; do case "$a" in /*) mkdir -p "$a" && printf "gitdir: $a/.gitdir\n" > "$a/.git"; break ;; esac; done`,
          },
        );

        const checkout = yield* renovateCheckout({ repository: url });

        expect(checkout.refused).toBeNull();
        const configured = Arr.filter(
          yield* askedIn(),
          (call) => call.cwd === source && pipe_(call.command, Str.startsWith("config --local")),
        );
        expect(Arr.map(configured, (call) => call.command)).toEqual([
          "config --local --unset-all credential.https://gitlab.example.com.helper",
          "config --local --add credential.https://gitlab.example.com.helper ",
          expect.stringMatching(
            /^config --local --add credential\.https:\/\/gitlab\.example\.com\.helper !.*glab config get token --host gitlab\.example\.com/,
          ),
        ]);
        expect(Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("clone")))).toBe(
          false,
        );
      }),
    ));

  test("a Renovate Run gets a detached checkout at the default branch, bound to no branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }]);

        const checkout = yield* renovateCheckout();

        const at = join(rig.root, ".collie", "worktrees", "project", "roaming");
        expect(checkout).toMatchObject({
          cwd: at,
          workspaceId: "wTasks",
          refused: null,
          branch: null,
          branchSource: null,
        });
        expect(checkout.worktree).toEqual({
          path: at,
          branch: "",
          managed_by: "git",
          workspace_id: null,
          created_by_collie: true,
          created_branch: false,
          created_on: null,
          made_at: expect.any(Number),
          root_tab_id: null,
          root_pane_id: null,
        });
        expect(yield* askedIn()).toContainEqual({
          cwd: rig.projectDir,
          command: `worktree add --detach -- ${at} origin/master`,
        });
        const commands = yield* asked();
        expect(
          Arr.some(
            commands,
            (c) => pipe_(c, Str.startsWith("worktree add")) && !pipe_(c, Str.includes("--detach")),
          ),
        ).toBe(false);
        expect(Arr.some(commands, (c) => /^(checkout|switch|stash|commit)\b/.test(c))).toBe(false);
      }),
    ));

  test("the repository input says which local checkout the Renovate worktree is cut from", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const elsewhere = join(rig.root, "work", "spilnu");
        yield* fs.makeDirectory(elsewhere, { recursive: true });
        yield* fakeGitWithCheckouts([{ path: elsewhere, branch: "master" }]);

        const checkout = yield* renovateCheckout({ repository: elsewhere });

        expect(checkout.cwd).toBe(join(rig.root, ".collie", "worktrees", "spilnu", "roaming"));
        expect(yield* askedIn()).toContainEqual({
          cwd: elsewhere,
          command: `worktree add --detach -- ${checkout.cwd} origin/master`,
        });
      }),
    ));

  test("a GitLab URL is cloned before the Renovate worktree is cut", () =>
    runOnPath(
      Effect.gen(function* () {
        const url = "https://gitlab.example.com/acme/spilnu/-/merge_requests";
        const source = join(rig.stateDir, "renovate-repositories", Bun.hash(url).toString(16));
        yield* fakeGitAnswering(
          {
            ...gitAnswers(),
            "worktree list --porcelain": porcelain([{ path: source, branch: "master" }]),
            config: "",
          },
          {},
          {
            clone: String.raw`mkdir -p "$4" && printf "gitdir: $4/.gitdir\n" > "$4/.git"`,
            "worktree add": String.raw`for a in "$@"; do case "$a" in /*) mkdir -p "$a" && printf "gitdir: $a/.gitdir\n" > "$a/.git"; break ;; esac; done`,
          },
        );
        yield* bin.add("glab", 'case "$1 $2" in "config get") printf token ;; *) exit 1 ;; esac');

        const checkout = yield* renovateCheckout({ repository: url });

        expect(yield* askedIn()).toContainEqual({
          cwd: rig.stateDir,
          command: `clone --quiet https://gitlab.example.com/acme/spilnu.git ${source}`,
        });
        expect(yield* askedIn()).toContainEqual({
          cwd: source,
          command: `worktree add --detach -- ${checkout.cwd} origin/master`,
        });
        expect(checkout.refused).toBeNull();
      }),
    ));

  test("two Renovate Runs on different repositories do not collide on a checkout path", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const other = join(rig.root, "work", "happytiger");
        yield* fs.makeDirectory(other, { recursive: true });
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }]);
        const here = yield* renovateCheckout();

        yield* fakeGitWithCheckouts([{ path: other, branch: "master" }]);
        const there = yield* renovateCheckout({ repository: other });

        expect(here.cwd).toBe(join(rig.root, ".collie", "worktrees", "project", "roaming"));
        expect(there.cwd).toBe(join(rig.root, ".collie", "worktrees", "happytiger", "roaming"));
        expect(here.cwd).not.toBe(there.cwd);
      }),
    ));

  test("the repository a checkout belongs to is git's, never the directory's own name", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // WARNING: a Renovate checkout is always named renovate and a branch-owning one after its branch, so the basename lies.
        const roaming = join(rig.root, ".collie", "worktrees", "project", "roaming");
        const owned = join(rig.root, ".collie", "worktrees", "project", "add-picker");
        for (const at of [roaming, owned]) {
          yield* fs.makeDirectory(at, { recursive: true });
        }
        yield* fakeGitWithCheckouts([
          { path: rig.projectDir, branch: "master" },
          { path: owned, branch: "add-picker" },
        ]);

        expect(yield* repositoryName(shell, roaming)).toBe("project");
        expect(yield* repositoryName(shell, owned)).toBe("project");
      }),
    ));

  test("a linked worktree of a repository picks the same destination the repository does", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const linked = join(rig.root, "worktrees", "some-feature");
        yield* fs.makeDirectory(linked, { recursive: true });
        yield* fakeGitWithCheckouts([
          { path: rig.projectDir, branch: "master" },
          { path: linked, branch: "some-feature" },
        ]);

        // WARNING: pointed at the linked worktree, the destination is still the repository's, or one repo gets two Renovate checkouts.
        const checkout = yield* renovateCheckout({ repository: linked });

        expect(checkout.cwd).toBe(join(rig.root, ".collie", "worktrees", "project", "roaming"));
        expect(checkout.cwd).not.toContain("some-feature");
      }),
    ));

  test("the roaming checkout fetches first, and falls back to a local default branch", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }]);

        yield* renovateCheckout();

        const commands = yield* asked();
        expect(Arr.some(commands, (c) => pipe_(c, Str.startsWith("fetch")))).toBe(true);
        expect(
          commands.indexOf(
            Option.getOrUndefined(
              Arr.findFirst(commands, (c) => pipe_(c, Str.startsWith("fetch"))),
            )!,
          ),
        ).toBeLessThan(
          commands.indexOf(
            Option.getOrUndefined(
              Arr.findFirst(commands, (c) => pipe_(c, Str.startsWith("worktree add"))),
            )!,
          ),
        );
      }),
    ));

  test("a roaming checkout whose origin will not fetch is refused rather than cut from a stale base", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }], {
          refusals: { fetch: "fatal: Could not read from remote repository." },
        });

        const checkout = yield* renovateCheckout();

        expect(checkout.refused).toContain("could not fetch origin");
        expect(checkout.refused).toContain("Could not read from remote repository");
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree add"))),
        ).toBe(false);
      }),
    ));

  test("a repository with no remote-tracking default branch is detached at the local one", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitAnswering(
          {
            "remote get-url origin": "git@gitlab.example.com:acme/app.git",
            fetch: "",
            "rev-parse --abbrev-ref HEAD": "master",
            "worktree list --porcelain": porcelain([{ path: rig.projectDir, branch: "master" }]),
          },
          {},
          {
            "worktree add":
              'for a in "$@"; do case "$a" in /*) mkdir -p "$a" && printf "gitdir: $a/.gitdir\n" > "$a/.git"; break ;; esac; done',
          },
        );

        const checkout = yield* renovateCheckout();

        expect(checkout.refused).toBe(null);
        const at = join(rig.root, ".collie", "worktrees", "project", "roaming");
        expect(yield* asked()).toContainEqual(`worktree add --detach -- ${at} master`);
      }),
    ));

  const worktreeOwnedBy = Effect.fn("worktreeTest.worktreeOwnedBy")(function* (
    at: string,
    repo: string,
  ) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(at, { recursive: true });
    yield* fs.writeFileString(`${at}/.git`, `gitdir: ${repo}/.git/worktrees/renovate\n`);
  });

  const renovateRunAt = (at: string) =>
    Effect.gen(function* () {
      const made = yield* (yield* FileSystem.FileSystem).stat(`${at}/.git`);
      const run = runFacts({
        id: "renovate-project",
        workflow: "renovate",
        cwd: at,
        worktree: {
          path: at,
          branch: "",
          created_by_collie: true,
          created_branch: false,
          created_on: null,
          managed_by: "git",
          workspace_id: null,
          made_at: Option.getOrThrow(made.mtime).getTime(),
          root_tab_id: null,
          root_pane_id: null,
        },
      });
      recorded.push(run);
      return run.id;
    });

  const fakeGitWithRoaming = (
    taken: string,
    answers: Record<string, string>,
    refusals: Record<string, string> = {},
    scripts: Record<string, string> = {},
  ) =>
    fakeGitAnswering(
      Rec.fromEntries(
        Arr.filter(
          Rec.toEntries({
            ...gitAnswers(),
            "worktree list --porcelain": porcelain([
              { path: rig.projectDir, branch: "master" },
              { path: taken, branch: "master" },
            ]),
            "status --porcelain": "",
            "rev-list HEAD --not --branches --remotes": "",
            "checkout --quiet --no-overwrite-ignore --detach": "",
            ...answers,
          }),
          ([match]) => !(match in scripts),
        ),
      ),
      refusals,
      {
        "worktree add --detach":
          'for a in "$@"; do case "$a" in /*) mkdir -p "$a"; break ;; esac; done',
        ...scripts,
      },
    );

  test("a second Renovate Run on one repository is refused while the first may go on, never handed its tree", () =>
    runOnPath(
      Effect.gen(function* () {
        const taken = join(rig.root, ".collie", "worktrees", "project", "roaming");
        yield* worktreeOwnedBy(taken, rig.projectDir);
        const runId = yield* renovateRunAt(taken);
        liveAs = `${runId} has not ended and may still go on in it`;
        yield* fakeGitWithRoaming(taken, {});

        const checkout = yield* renovateCheckout();

        expect(checkout.refused).toBe(
          `no worktree for ${rig.projectDir}: ${taken} is a checkout of ${rig.projectDir}, recorded by Run ${runId}: ${runId} has not ended and may still go on in it`,
        );
        expect(checkout.worktree).toBe(null);
        expect(checkout.cwd).toBe(rig.projectDir);
        expect(yield* asked()).not.toContain(`worktree add --detach ${taken} origin/master`);
        const commands = yield* asked();
        expect(Arr.some(commands, (c) => pipe_(c, Str.startsWith("worktree add")))).toBe(false);
        expect(Arr.some(commands, (c) => pipe_(c, Str.startsWith("worktree remove")))).toBe(false);
        expect(Arr.some(commands, (c) => pipe_(c, Str.startsWith("checkout")))).toBe(false);
        expect(yield* (yield* FileSystem.FileSystem).readFileString(`${taken}/.git`)).toContain(
          `gitdir: ${rig.projectDir}/.git/worktrees/renovate`,
        );
      }),
    ));

  test("a Renovate Run takes over the checkout an ended Run of the repository left, at the default branch", () =>
    runOnPath(
      Effect.gen(function* () {
        const taken = join(rig.root, ".collie", "worktrees", "project", "roaming");
        yield* worktreeOwnedBy(taken, rig.projectDir);
        const runId = yield* renovateRunAt(taken);
        yield* fakeGitWithRoaming(taken, {});

        const checkout = yield* renovateCheckout();

        expect(checkout.refused).toBe(null);
        expect(checkout.cwd).toBe(taken);
        expect(checkout.worktree).toMatchObject({ path: taken, branch: "", managed_by: "git" });
        expect(checkout.note).toBe(
          `took worktree ${taken} over from Run ${runId}, detached at origin/master`,
        );
        expect(releases).toBe(1);
        expect(yield* askedIn()).toContainEqual({
          cwd: taken,
          command: "checkout --quiet --no-overwrite-ignore --detach origin/master",
        });
        const commands = yield* asked();
        expect(Arr.some(commands, (c) => pipe_(c, Str.startsWith("worktree add")))).toBe(false);
        expect(Arr.some(commands, (c) => pipe_(c, Str.startsWith("worktree remove")))).toBe(false);
        // WARNING: a fetch can prune the only ref a commit was on, so what would be lost is read after it.
        const fetched = commands.indexOf("fetch --quiet origin");
        expect(fetched).toBeGreaterThanOrEqual(0);
        expect(commands.indexOf("rev-list HEAD --not --branches --remotes")).toBeGreaterThan(
          fetched,
        );
        // WARNING: recorded as the new Run's before the lock goes, so the next start finds it taken.
        expect(claims).toEqual([{ path: taken, locked: true }]);
      }),
    ));

  const realGit = (cwd: string, ...args: Array<string>) =>
    Effect.flatMap(shell("git", args, cwd), (ran) =>
      ran.code === 0 ? Effect.void : Effect.die(`git ${Arr.join(args, " ")}: ${ran.stderr}`),
    );

  const roamingMovedTo = Effect.fn("worktreeTest.roamingMovedTo")(function* (head: {
    install: string;
    dependencies?: string;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const remote = join(rig.root, "remote.git");
    const upstream = join(rig.root, "upstream");
    const taken = join(rig.root, ".collie", "worktrees", "project", "roaming");
    yield* realGit(rig.root, "init", "-q", "--bare", "-b", "master", remote);
    yield* realGit(rig.root, "clone", "-q", remote, upstream);
    yield* realGit(upstream, "config", "user.email", "test@example.com");
    yield* realGit(upstream, "config", "user.name", "Test");
    yield* realGit(upstream, "checkout", "-q", "-b", "master");
    yield* fs.writeFileString(join(upstream, ".gitignore"), "node_modules/\n");
    yield* realGit(upstream, "add", "-A");
    yield* realGit(upstream, "commit", "-q", "-m", "head 1");
    yield* realGit(upstream, "push", "-q", "origin", "master");
    yield* realGit(rig.root, "clone", "-q", remote, rig.projectDir);
    yield* realGit(rig.projectDir, "worktree", "add", "-q", "--detach", taken, "origin/master");
    yield* renovateRunAt(taken);
    yield* fs.makeDirectory(join(upstream, ".collie"));
    yield* fs.writeFileString(
      join(upstream, ".collie", "dependencies.json"),
      head.dependencies ?? '{ "executable": "sh", "argv": ["install.sh"] }',
    );
    yield* fs.writeFileString(join(upstream, "install.sh"), head.install);
    yield* realGit(upstream, "add", "-A");
    yield* realGit(upstream, "commit", "-q", "-m", "head 2");
    yield* realGit(upstream, "push", "-q", "origin", "master");
    return taken;
  });

  test("a taken-over roaming checkout has its new head's dependencies installed before a check runs in it", () =>
    runOnPath(
      Effect.gen(function* () {
        const taken = yield* roamingMovedTo({
          install: String.raw`mkdir -p node_modules/.bin && printf "#!/bin/sh\nexit 0\n" > node_modules/.bin/tool && chmod +x node_modules/.bin/tool`,
        });

        const checkout = yield* renovateCheckout();

        expect(checkout.refused).toBe(null);
        expect(checkout.cwd).toBe(taken);
        expect((yield* shell("sh", ["-c", "node_modules/.bin/tool"], checkout.cwd)).code).toBe(0);
        expect(checkout.note).toEndWith(
          "; brought its dependencies to its head with sh install.sh",
        );
      }),
    ));

  test("a roaming start is refused with what the declared dependencies command said when it fails", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* roamingMovedTo({ install: 'echo "lockfile had changes but is frozen" >&2; exit 1' });

        const checkout = yield* renovateCheckout();

        expect(checkout.refused).toContain("sh install.sh");
        expect(checkout.refused).toContain("lockfile had changes but is frozen");
      }),
    ));

  test("a roaming start is refused naming a dependencies file that does not decode, never read as none", () =>
    runOnPath(
      Effect.gen(function* () {
        const taken = yield* roamingMovedTo({
          install: "exit 0",
          dependencies: '{ "executable": ',
        });

        const checkout = yield* renovateCheckout();

        expect(checkout.refused).toContain(join(taken, ".collie", "dependencies.json"));
      }),
    ));

  test("a checkout made at a recorded path since the Run recorded it is passed over, never taken over", () =>
    runOnPath(
      Effect.gen(function* () {
        const taken = join(rig.root, ".collie", "worktrees", "project", "roaming");
        yield* worktreeOwnedBy(taken, rig.projectDir);
        const runId = yield* renovateRunAt(taken);
        yield* (yield* FileSystem.FileSystem).utimes(`${taken}/.git`, 0, 1000);
        yield* fakeGitWithRoaming(taken, {});

        const checkout = yield* renovateCheckout();

        expect(checkout.cwd).toBe(`${taken}-2`);
        expect(checkout.note).toBe(
          `passed over ${taken}: a checkout of ${rig.projectDir}, recorded by Run ${runId}, kept: not the checkout that Run made; created worktree ${taken}-2 detached at origin/master`,
        );
        expect(releases).toBe(0);
        expect(Arr.some(yield* asked(), (c) => pipe_(c, Str.startsWith("checkout")))).toBe(false);
      }),
    ));

  test("an ended Run's checkout that holds work is kept for it and passed over, and its agents are left alone", () =>
    runOnPath(
      Effect.gen(function* () {
        const taken = join(rig.root, ".collie", "worktrees", "project", "roaming");
        yield* worktreeOwnedBy(taken, rig.projectDir);
        // WARNING: the earlier Run's own record is the only proof that a checkout is a Renovate Run's.
        const runId = yield* renovateRunAt(taken);
        const held = `passed over ${taken}: a checkout of ${rig.projectDir}, recorded by Run ${runId}, kept:`;

        yield* fakeGitWithRoaming(taken, { "status --porcelain": " M package.json\n" });
        const dirty = yield* renovateCheckout();
        yield* fakeGitWithRoaming(taken, {
          "rev-list HEAD --not --branches --remotes": String.raw`a1\nb2\n`,
        });
        const unpushed = yield* renovateCheckout();

        expect(dirty.cwd).toBe(`${taken}-2`);
        expect(dirty.note).toStartWith(`${held} uncommitted changes; created worktree ${taken}-2`);
        expect(unpushed.note).toStartWith(`${held} 2 commits on no branch or remote; `);
        expect(releases).toBe(0);
        expect(Arr.some(yield* asked(), (c) => pipe_(c, Str.startsWith("checkout")))).toBe(false);
      }),
    ));

  test("a roaming start is refused when git will not list the worktrees under the lock, not passed past a live owner", () =>
    runOnPath(
      Effect.gen(function* () {
        const taken = join(rig.root, ".collie", "worktrees", "project", "roaming");
        yield* worktreeOwnedBy(taken, rig.projectDir);
        const runId = yield* renovateRunAt(taken);
        liveAs = `${runId} has not ended and may still go on in it`;
        const listedOnce = join(rig.root, "listed-once");
        const listing = porcelain([
          { path: rig.projectDir, branch: "master" },
          { path: taken, branch: "master" },
        ]);
        yield* fakeGitWithRoaming(
          taken,
          {},
          {},
          {
            "worktree list --porcelain": `if [ -e "${listedOnce}" ]; then exit 1; fi; touch "${listedOnce}"; printf '%s' "${listing}"`,
          },
        );

        const checkout = yield* renovateCheckout();

        expect(checkout.refused).toContain(`could not list the worktrees of ${rig.projectDir}`);
        expect(checkout.cwd).toBe(rig.projectDir);
        expect(Arr.some(yield* asked(), (c) => pipe_(c, Str.startsWith("worktree add")))).toBe(
          false,
        );
      }),
    ));

  test("an ended Run's checkout git cannot read is refused, never passed over for another", () =>
    runOnPath(
      Effect.gen(function* () {
        const taken = join(rig.root, ".collie", "worktrees", "project", "roaming");
        yield* worktreeOwnedBy(taken, rig.projectDir);
        const runId = yield* renovateRunAt(taken);
        const held = `${taken} is a checkout of ${rig.projectDir}, recorded by Run ${runId}:`;

        yield* fakeGitWithRoaming(taken, {}, { "status --porcelain": "fatal: index file corrupt" });
        const status = yield* renovateCheckout();
        yield* fakeGitWithRoaming(
          taken,
          {},
          {
            "rev-list HEAD --not --branches --remotes": "fatal: bad object HEAD",
          },
        );
        const unpushed = yield* renovateCheckout();

        expect(status.refused).toContain(`${held} could not read the working tree`);
        expect(unpushed.refused).toContain(`${held} could not read what is unpushed`);
        expect(status.cwd).toBe(rig.projectDir);
        expect(releases).toBe(0);
        expect(Arr.some(yield* asked(), (c) => pipe_(c, Str.startsWith("worktree add")))).toBe(
          false,
        );
      }),
    ));

  test("an ended Run's checkout its agents wrote to while being closed is refused, not passed over", () =>
    runOnPath(
      Effect.gen(function* () {
        const taken = join(rig.root, ".collie", "worktrees", "project", "roaming");
        yield* worktreeOwnedBy(taken, rig.projectDir);
        const runId = yield* renovateRunAt(taken);
        const read = join(rig.root, "status-read");
        yield* fakeGitWithRoaming(
          taken,
          {},
          {},
          {
            "status --porcelain": `if [ -e "${read}" ]; then printf ' M package.json\\n'; else touch "${read}"; fi`,
          },
        );

        const checkout = yield* renovateCheckout();

        expect(checkout.refused).toContain(
          `${taken} is a checkout of ${rig.projectDir}, recorded by Run ${runId}, kept: uncommitted changes`,
        );
        expect(checkout.cwd).toBe(rig.projectDir);
        expect(releases).toBe(1);
        const commands = yield* asked();
        expect(Arr.some(commands, (c) => pipe_(c, Str.startsWith("worktree add")))).toBe(false);
        expect(Arr.some(commands, (c) => pipe_(c, Str.startsWith("checkout")))).toBe(false);
      }),
    ));

  test("two repositories of the same name never share one Renovate checkout: the other's is passed over", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // WARNING: the path is named after the repository, not its location, so two projects want the same path.
        const other = join(rig.root, "elsewhere", "project");
        yield* fs.makeDirectory(other, { recursive: true });
        const taken = join(rig.root, ".collie", "worktrees", "project", "roaming");
        yield* worktreeOwnedBy(taken, rig.projectDir);
        yield* fakeGitWithCheckouts([{ path: other, branch: "master" }]);

        const checkout = yield* renovateCheckout({ repository: other });

        expect(checkout.note).toStartWith(
          `passed over ${taken}: a checkout of ${rig.projectDir}, kept: another clone's; created worktree ${taken}-2`,
        );
        expect(checkout.cwd).toBe(`${taken}-2`);
        expect(yield* fs.readFileString(`${taken}/.git`)).toContain(
          `gitdir: ${rig.projectDir}/.git`,
        );
      }),
    ));

  test("a path in the way that will not say whose it is is passed over, rather than being built over", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const at = join(rig.root, ".collie", "worktrees", "project", "roaming");
        // WARNING: something there and nothing says what: it is named and left, never a worktree added on top of it.
        yield* fs.makeDirectory(at, { recursive: true });
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }]);

        const checkout = yield* renovateCheckout();

        expect(checkout.note).toStartWith(
          `passed over ${at}: a checkout that does not say which repository it belongs to, kept: recorded by no Run; created worktree ${at}-2`,
        );
        expect(yield* asked()).not.toContainEqual(expect.stringMatching(`^worktree add .*${at} `));
      }),
    ));

  test("a destination another Run is claiming right now is refused, not looked at twice", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }]);
        const at = join(rig.root, ".collie", "worktrees", "project", "roaming");
        yield* fs.writeFileString(
          destinationLock(rig.stateDir, at),
          `{"pid":${process.pid},"start":null}\n`,
        );

        const checkout = yield* renovateCheckout();

        expect(checkout.refused).toBe(
          `no worktree for ${rig.projectDir}: ${at} is being claimed by another Run starting now`,
        );
        expect(checkout.worktree).toBe(null);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree add"))),
        ).toBe(false);
      }),
    ));

  test("a repository git will not add a detached worktree in is a Run that does not start", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitWithCheckouts([{ path: rig.projectDir, branch: "master" }], {
          refusals: { "worktree add": "fatal: could not create leading directories" },
        });

        const checkout = yield* renovateCheckout();

        expect(checkout.refused).toBe(
          `no worktree for ${rig.projectDir}: fatal: could not create leading directories`,
        );
        expect(checkout.worktree).toBe(null);
        expect(checkout.cwd).toBe(rig.projectDir);
      }),
    ));

  test("a workflow that changes nothing works where it was started, and is not refused", () =>
    runOnPath(
      Effect.gen(function* () {
        const checkout = yield* checkoutFor(new Herdr(rig.pluginEnv()), {
          stateDir: rig.stateDir,
          cwd: rig.projectDir,
          workflow: "review",
          checkout: "none",
          name: "!42",
          inputs: {},
          workspaceId: "wT",
          workspaceLabel: "Collie",
        });

        expect(checkout).toEqual({
          cwd: rig.projectDir,
          workspaceId: "wT",
          workspaceLabel: "Collie",
          worktree: null,
          note: "",
          refused: null,
          branch: null,
          task: null,
          branchSource: null,
        });
        expect(yield* rig.cmds()).toEqual([]);
      }),
    ));

  test("a merge request Collie cannot read is a run that does not start", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("some-other-branch");
        yield* bin.add(
          "glab",
          `case "$1 $2 $3" in "config get token") echo glpat-test ;; "api "*) exit 1 ;; esac; exit 0`,
        );

        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "mr:42",
            target_kind: "mr",
          }),
        ).toMatchObject({ refused: "could not read !42: GitLab answered 404: 404" });
        yield* bin.add("glab", `exit 1`);
        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "mr:42",
            target_kind: "mr",
          }).pipe(Effect.provide(Layer.fresh(forgeHttpOnPath))),
        ).toMatchObject({
          refused: "could not read !42: glab is not logged in to gitlab.example.com",
        });
      }),
    ));

  test("a merge request in another project cannot be fixed from this checkout", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitAnswering({
          "remote get-url origin": "git@gitlab.example.com:acme/app.git",
          "symbolic-ref --short refs/remotes/origin/HEAD": "origin/master",
        });
        yield* bin.add("glab", `echo '{"source_branch": "theirs"}'`);

        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "mr:gitlab.example.com/other/thing!7",
            target_kind: "mr",
          }),
        ).toMatchObject({
          refused:
            "other/thing!7 is in gitlab.example.com/other/thing, and this is a checkout of gitlab.example.com/acme/app",
        });
      }),
    ));

  test("an agent working in a subdirectory of a checkout keeps it", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();
        yield* liveAgent("1-9", `${worktreePath}/src`);

        expect(yield* prune()).toEqual(["kept wt · an agent is working in it"]);
      }),
    ));

  test("a finished Run's own agent, idle in its core terminal, does not keep its checkout", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt", { panes: ["1-5"] });
        yield* settledGit();
        yield* mergedMr();
        yield* liveAgent("1-5", worktreePath);

        expect(yield* prune()).toEqual(["♻ removed wt · merged in !14"]);
        expect(yield* killedTerminals()).toEqual([registered[0]!.paneId]);
      }),
    ));

  test("a finished Run's own agent still working in its tab keeps the checkout", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt", { panes: ["1-5"] });
        yield* settledGit();
        yield* mergedMr();
        yield* liveAgent("1-5", worktreePath, "working");

        expect(yield* prune()).toEqual(["kept wt · an agent is working in it"]);
      }),
    ));

  test("a board outside any repository still sweeps the checkouts the Runs recorded", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const worktreePath = yield* collieWorktree("wt", { managedBy: "git", workspaceId: null });
        yield* settledGit();
        yield* mergedMr();
        // WARNING: herdr refuses to list worktrees from Home, so the sweep asks the recorded checkout instead.
        const home = join(rig.root, "home");
        yield* fs.makeDirectory(home, { recursive: true });
        const herdr = new Herdr(rig.pluginEnv());
        yield* settledGit({
          "worktree list --porcelain": `$(if [ "$PWD" != "${home}" ]; then printf '%s' '${porcelain([{ path: rig.projectDir, branch: "master" }, ...listedCheckouts])}'; fi)`,
        });

        expect(
          yield* pruneWorktrees({
            herdr,
            stateDir: rig.stateDir,
            runs: recorded,
            registered,
            cwd: home,
            settling,
          }),
        ).toEqual(["♻ removed wt · merged in !14"]);
        expect(yield* asked()).toContain(`worktree remove -- ${worktreePath}`);
      }),
    ));

  test("a hand-made checkout at the path a Collie one used is not a candidate", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt");
        listedCheckouts = [{ branch: "by-hand", path: worktreePath }];
        const fs = yield* FileSystem.FileSystem;
        const replacedAt = DateTime.toDateUtc(
          DateTime.makeUnsafe(recorded[0]!.worktree!.made_at! + 1000),
        );
        yield* fs.utimes(`${worktreePath}/.git`, replacedAt, replacedAt);
        yield* settledGit();
        yield* mergedMr();

        expect(yield* prune()).toEqual([]);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(false);
      }),
    ));

  test("a merged branch whose remote-tracking ref was pruned away is settled", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* mergedMr();
        yield* settledGit({
          "rev-parse --abbrev-ref --symbolic-full-name @{u}": "",
          "symbolic-ref --short refs/remotes/origin/HEAD": "origin/master",
          "rev-list HEAD --not": "",
        });

        expect(yield* prune()).toEqual(["♻ removed wt · merged in !14"]);
      }),
    ));

  test("without an upstream, a commit that is on no other branch keeps the checkout", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* mergedMr();
        yield* settledGit({
          "rev-parse --abbrev-ref --symbolic-full-name @{u}": "",
          "symbolic-ref --short refs/remotes/origin/HEAD": "origin/master",
          "rev-list HEAD --not": String.raw`c1\nc2`,
        });

        expect(yield* prune()).toEqual(["kept wt · 2 commit(s) on no remote"]);
      }),
    ));

  test("the branch is deleted from the repository's own checkout, not the one that went", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();

        expect(yield* prune()).toEqual(["♻ removed wt · merged in !14"]);
        const deleted = Arr.filter(yield* askedIn(), (call) => call.command === "branch -d -- wt");
        expect(deleted).toHaveLength(1);
        expect(deleted[0]?.cwd).not.toBe(worktreePath);
        expect(deleted[0]?.cwd).toBe(rig.projectDir);
      }),
    ));

  test("a diff of two refs that are not branches has nothing to fix on", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit("on-this-one");

        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "branch:main...HEAD",
            target_kind: "branch",
          }),
        ).toMatchObject({
          refused: "HEAD is not a branch, so there is nothing to fix on it",
        });
        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "branch:1a2b3c4...9f8e7d6",
            target_kind: "branch",
          }),
        ).toMatchObject({
          refused: "9f8e7d6 is not a branch, so there is nothing to fix on it",
        });
      }),
    ));

  test("a run parked for a human keeps the checkout it will carry on in", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        recorded = Arr.map(recorded, (run) => ({ ...run, state: "waiting" as const }));
        yield* settledGit();
        yield* mergedMr();

        expect(yield* prune()).toEqual(["kept wt · a run is still working in it"]);
      }),
    ));

  test("a stopped run keeps the checkout a resume carries on in, until its work lands", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = yield* collieWorktree("wt");
        recorded = Arr.map(recorded, (run) => ({ ...run, state: "stopped" as const }));
        yield* settledGit();
        settling = { ...settling, openOn: new Map([[onBranch(rig.projectDir, "wt"), "!14"]]) };
        expect(yield* prune()).toEqual(["kept wt · a stopped run can resume in it"]);

        yield* mergedMr();
        expect(Arr.map((yield* sweeper().judge).remove, (item) => item.target)).toEqual([at]);
      }),
    ));

  test("a stopped run whose check still runs keeps its checkout, though its work landed", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = yield* collieWorktree("wt", { state: "stopped" });
        yield* settledGit();
        yield* mergedMr();
        yield* (yield* RunRecords).setControl(
          RUNNING_CHECK,
          "",
          encodeCheckRecord({
            id: "run-wt@1-a",
            run: "run-wt",
            name: "check",
            by: "collie",
            leader: { pid: 4242, started: "1", group: 4242 },
            host: { pid: 4241, started: "1" },
            started: "2026-10-26T00:00:00.000Z",
          }),
          "run-wt@1-a",
        );

        const judged = yield* sweeper().judge;
        expect(judged.remove).toEqual([]);
        expect(judged.keep).toEqual([
          { kind: "worktree", target: at, reason: "its check is still running in it" },
        ]);
      }),
    ));

  test("an agent that started elsewhere and moved into a checkout keeps it", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();
        yield* liveAgent("1-9", rig.projectDir, "working", worktreePath);

        expect(yield* prune()).toEqual(["kept wt · an agent is working in it"]);
      }),
    ));

  test("with no upstream, a branch the remote still has is kept", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        // WARNING: a checkout whose branch is still there is not settled, upstream ref or no.
        yield* bin.add("glab", `exit 1`);
        yield* settledGit({
          "rev-parse --abbrev-ref --symbolic-full-name @{u}": "",
          "symbolic-ref --short refs/remotes/origin/HEAD": "origin/master",
          "rev-list HEAD --not": "",
          "ls-remote --heads origin": "deadbeef refs/heads/wt",
        });

        expect(yield* prune()).toEqual(["kept wt · still on the remote"]);
      }),
    ));

  test("one repository's board neither forgets nor reports another's", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* collieWorktree("wt");
        yield* mergedMr();
        yield* settledGit({ "status --porcelain": " M src/main.ts" });

        expect(yield* prune()).toEqual(["kept wt · uncommitted changes"]);

        // WARNING: another repository's sweep shares the installation's state file and leaves this one's verdict alone.
        const elsewhere = join(rig.root, "another-repo");
        yield* fs.makeDirectory(elsewhere, { recursive: true });
        yield* settledGit({
          "worktree list --porcelain": porcelain([{ path: elsewhere, branch: "master" }]),
        });
        expect(
          yield* pruneWorktrees({
            herdr: new Herdr(rig.pluginEnv()),
            stateDir: rig.stateDir,
            runs: [],
            registered,
            cwd: elsewhere,
            settling,
          }),
        ).toEqual([]);

        const kept = yield* fs.readFileString(join(rig.stateDir, "worktrees.json"));
        expect(kept).toContain("kept wt · uncommitted changes");
        expect(kept).toContain(rig.projectDir);
      }),
    ));

  test("a branch git will not delete is a removal that keeps saying so", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* mergedMr();
        yield* settledGit({}, { "branch -d": "error: the branch 'wt' is not fully merged" });

        expect(yield* prune()).toEqual([
          "♻ removed wt · branch wt kept: error: the branch 'wt' is not fully merged",
        ]);

        expect(yield* prune()).toEqual([
          "♻ removed wt · branch wt kept: error: the branch 'wt' is not fully merged",
        ]);
      }),
    ));

  test("a run chained from inside a worktree reuses its branch checkout", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = join(rig.root, "worktrees", "add-picker");
        const fs = yield* FileSystem.FileSystem;
        yield* fs.makeDirectory(at, { recursive: true });
        yield* fakeGitWithCheckouts([
          { path: rig.projectDir, branch: "master" },
          { path: at, branch: "add-picker" },
        ]);
        const checkout = yield* checkoutFor(new Herdr(rig.pluginEnv()), {
          stateDir: rig.stateDir,
          cwd: at,
          workflow: "implement",
          checkout: "branch",
          name: "Add a picker",
          login: LOGIN,
          inputs: { plan_kind: "text" },
          explicit: "add-picker",
        });
        expect(checkout.refused).toBeNull();
        expect(checkout.worktree).toMatchObject({ path: at, created_by_collie: false });
        expect(
          Arr.some(yield* asked(), (call) => pipe_(call, Str.startsWith("worktree add"))),
        ).toBe(false);
      }),
    ));

  test("a reviewed branch that is not on the remote at all is refused", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGit();
        yield* bin.add("glab", `echo '{"source_branch": "long-gone"}'`);

        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "mr:gitlab.example.com/acme/app!42",
            target_kind: "mr",
          }),
        ).toMatchObject({
          refused: "long-gone is not on the remote, so there is no reviewed work to fix",
        });
        expect(yield* asked()).toContain(
          "fetch -- origin +refs/heads/long-gone:refs/remotes/origin/long-gone",
        );
      }),
    ));

  test("a reviewed branch that exists only here is checked out as it is", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitAnswering(
          {
            ...gitAnswers(),
            "worktree list --porcelain": porcelain([{ path: rig.projectDir, branch: "master" }]),
            "rev-parse --verify refs/heads/unpushed": "deadbeef",
            "rev-parse --verify --quiet refs/heads/unpushed": "deadbeef",
          },
          { "fetch origin": "fatal: unable to access 'https://gitlab.example.com/'" },
          {
            "worktree add": String.raw`for a in "$@"; do case "$a" in /*) mkdir -p "$a" && printf "gitdir: $a/.gitdir\n" > "$a/.git"; break ;; esac; done`,
          },
        );

        const checkout = yield* checkoutFor(new Herdr(rig.pluginEnv()), {
          stateDir: rig.stateDir,
          cwd: rig.projectDir,
          workflow: "review",
          checkout: "branch",
          name: "r-review",
          inputs: {
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "branch:master...unpushed",
          },
          strategies: SHIPPED_STRATEGIES,
        });

        const at = join(rig.root, ".collie", "worktrees", "project", "unpushed");
        expect(checkout).toMatchObject({ cwd: at, branch: "unpushed", refused: null });
        expect(checkout.worktree).toMatchObject({ path: at, created_by_collie: true });
        expect(yield* askedIn()).toContainEqual({
          cwd: rig.projectDir,
          command: `worktree add -- ${at} unpushed`,
        });
      }),
    ));

  test("a merge request from a fork is refused even where its branch name is local here", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* fakeGitAnswering({
          ...gitAnswers(),
          "rev-parse --verify refs/heads/fix-the-parser": "deadbeef",
          "rev-parse --verify --quiet refs/heads/fix-the-parser": "deadbeef",
        });
        yield* bin.add(
          "glab",
          `echo '{"source_branch": "fix-the-parser", "source_project_id": 7, "target_project_id": 3}'`,
        );

        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "mr:gitlab.example.com/acme/app!42",
            target_kind: "mr",
          }),
        ).toMatchObject({
          refused: "acme/app!42 comes from a fork, so its branch is not in this checkout",
        });
      }),
    ));

  test("a checkout with no GitLab remote cannot be shown to be the reviewed project", () =>
    runOnPath(
      Effect.gen(function* () {
        // WARNING: a bare mr:42 came from this remote; a checkout with no remote names no merge request.
        yield* fakeGitAnswering({
          "symbolic-ref --short refs/remotes/origin/HEAD": "origin/master",
        });
        yield* bin.add("glab", `echo '{"source_branch": "theirs"}'`);

        expect(
          yield* plan({
            plan: "/runs/review-1",
            plan_kind: "review",
            target: "mr:gitlab.example.com/acme/app!42",
            target_kind: "mr",
          }),
        ).toMatchObject({
          refused: `${rig.projectDir} has no remote, so acme/app!42 may not be its own`,
        });
      }),
    ));

  test("a checkout made again by hand at the same path and branch is not a candidate", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const worktreePath = yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();

        yield* Effect.sleep("10 millis");
        yield* fs.writeFileString(`${worktreePath}/.git`, `gitdir: ${worktreePath}/.gitdir\n`);

        expect(yield* prune()).toEqual([]);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(false);
      }),
    ));

  const sweeper = (herdr = new Herdr(rig.pluginEnv())) =>
    worktreesSweeper({
      herdr,

      stateDir: rig.stateDir,
      runs: recorded,
      registered,
      cwd: rig.projectDir,
      settling: Effect.sync(() => settling),
    });

  test("cleanup lists a settled worktree as removable, and sweeping removes it", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();

        const judged = yield* sweeper().judge;
        expect(judged.remove).toEqual([
          { kind: "worktree", target: at, bytes: expect.any(Number), reason: "merged in !14" },
        ]);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(false);

        const report = yield* sweep([sweeper()], rig.stateDir, "host");
        expect(Arr.map(report.remove, (item) => item.target)).toEqual([at]);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(true);
      }),
    ));

  test("cleanup keeps an unsettled worktree, naming the first condition it fails", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = yield* collieWorktree("wt");
        yield* settledGit({ "status --porcelain": " M src/a.ts" });
        yield* mergedMr();

        const judged = yield* sweeper().judge;
        expect(judged.remove).toEqual([]);
        expect(judged.keep).toEqual([
          { kind: "worktree", target: at, reason: "uncommitted changes" },
        ]);
      }),
    ));

  test("cleanup keeps every worktree when core will not list agents, and says why", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();
        const herdr = new UnreadableCore(rig.pluginEnv());

        const report = yield* sweep([sweeper(herdr)], rig.stateDir, "host");
        expect(report.remove).toEqual([]);
        expect(report.keep).toEqual([
          { kind: "worktree", target: at, reason: "could not ask core what is live" },
        ]);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(false);
      }),
    ));

  test("a merge the merge watch recorded on GitHub settles a branch still on the remote", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = yield* collieWorktree("wt");
        recorded = Arr.map(recorded, (run) => ({ ...run, mr: "https://github.com/o/r/pull/5" }));
        yield* settledGit({ "ls-remote --heads origin": "deadbeef refs/heads/wt" });
        yield* forgeAnswered(
          '{"github.com/o/r#5":{"state":"merged","checks":{"state":"passed"},"head":"abc","read":"2026-09-14T09:00:00Z"}}',
        );
        settling = yield* settlingOf({
          stateDir: rig.stateDir,
          runs: recorded,
          views: [],
          tasks: [],

          protect: [],
        });

        expect(yield* prune()).toEqual(["♻ removed wt · merged in o/r#5"]);
        expect(yield* asked()).not.toContain(`ls-remote --heads origin wt`);
        expect(
          Arr.some(
            yield* askedIn(),
            (one) => one.cwd === at && one.command === "status --porcelain",
          ),
        ).toBe(true);
      }),
    ));

  test("a legacy bare mr: target is settled as the merge request of its checkout's project", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        recorded = Arr.map(recorded, (run) => ({ ...run, mr: "mr:42" }));
        yield* fakeGitAnswering({
          "worktree list --porcelain": porcelain([
            { path: rig.projectDir, branch: "master" },
            ...listedCheckouts,
          ]),
          "remote get-url origin": "git@gitlab.example.com:group/app.git",
          "status --porcelain": "",
          "rev-parse --abbrev-ref --symbolic-full-name @{u}": "origin/wt",
          "rev-list HEAD --not": "",
          remote: "origin",
          "ls-remote --heads origin": "deadbeef refs/heads/wt",
          "worktree remove": "",
          "branch -d": "Deleted branch.",
        });
        yield* forgeAnswered(
          '{"gitlab.example.com/group/app!42":{"state":"merged","read":"2026-09-14T09:00:00Z"},"gitlab.example.com/group/web!42":{"state":"open","read":"2026-09-14T09:00:00Z"}}',
        );
        yield* Branches.use((branches) =>
          branches.put(
            new Map(
              Arr.map(recorded, (run) => [
                branchKey(run.cwd, run.branch),
                { head: null, project: "gitlab.example.com/group/app", movement: null },
              ]),
            ),
          ),
        );
        settling = yield* settlingOf({
          stateDir: rig.stateDir,
          runs: recorded,
          views: [],
          tasks: [],

          protect: [],
        });

        expect(yield* prune()).toEqual(["♻ removed wt · merged in 42"]);
      }),
    ));

  test("a squash-merged branch goes when its head is the head that merged", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* mergedMr("abc123");
        yield* settledGit({
          "rev-parse --abbrev-ref --symbolic-full-name @{u}": "",
          "rev-list HEAD --not": String.raw`c1\nc2`,
          "rev-parse HEAD": "abc123",
        });

        expect(yield* prune()).toEqual(["♻ removed wt · merged in !14"]);
      }),
    ));

  test("a squash-merged branch whose head moved on since keeps its checkout", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* mergedMr("abc123");
        yield* settledGit({
          "rev-parse --abbrev-ref --symbolic-full-name @{u}": "",
          "rev-list HEAD --not": "c3",
          "rev-parse HEAD": "fff999",
        });

        expect(yield* prune()).toEqual(["kept wt · 1 commit(s) on no remote"]);
      }),
    ));

  test("the plugin root is never removed, even where a Run recorded it", () =>
    runOnPath(
      Effect.gen(function* () {
        const at = yield* collieWorktree("wt");
        yield* settledGit();
        yield* mergedMr();
        settling = { ...settling, protect: new Set([at]) };

        expect(yield* prune()).toEqual([]);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(false);
      }),
    ));

  const OWED_MR = "https://gitlab.cego.dk/mk/support/-/merge_requests/279";
  const SHARED_TASK: TaskRecord = {
    id: "task-1",
    workspace: "w7",
    label: "support | nuxt ci",
    cwd: "/project",
    root_pane: "w7-p1",
    created_at: "2026-09-14T07:00:00.000Z",
  };
  const AFTER_ENDING = epochMs("2026-09-14T11:00:00Z");

  const sharedCheckout = Effect.fn("worktreeTest.sharedCheckout")(function* (
    state: "open" | "merged",
    abandoned = false,
  ) {
    const at = yield* collieWorktree("wt", { state: "failed" });
    yield* settledGit({ "ls-remote --heads origin": "deadbeef refs/heads/wt" });
    const shared = {
      task: SHARED_TASK.id,
      mr: OWED_MR,
      branch: "wt",
      worktree: recorded[0]!.worktree,
      project: rig.projectDir,
      cwd: at,
    };
    const first = yield* madeRun(rig.stateDir, {
      ...shared,
      id: "run-first",
      state: "failed",
      created: "2026-09-14T08:00:00Z",
      finished: "2026-09-14T08:30:00Z",
    });
    const second = yield* madeRun(rig.stateDir, {
      ...shared,
      id: "run-second",
      state: "succeeded",
      created: "2026-09-14T08:40:00Z",
      finished: "2026-09-14T09:30:00Z",
    });
    yield* recordDisposition(first.dir, {
      at: "2026-09-14T09:00:00Z",
      by: "cli:recovery",
      kind: "superseded",
      ref: `${second.id}; ${OWED_MR}`,
      note: null,
    });
    if (abandoned) {
      yield* recordDisposition(second.dir, {
        at: "2026-09-14T09:40:00Z",
        by: "mk",
        kind: "abandoned",
        ref: "",
        note: null,
      });
    }
    recorded = [first, second];
    yield* forgeAnswered(
      `{"gitlab.cego.dk/mk/support!279":{"state":"${state}","read":"2026-09-14T09:00:00Z"}}`,
    );
    const views = yield* buildBoard({
      env: readEnv({ COLLIE_STATE_DIR: rig.stateDir, COLLIE_CWD: rig.projectDir }),
      runs: recorded,
      tasks: [SHARED_TASK],
      registered: [],
      proposals: [],
      now: AFTER_ENDING,
      head: () => Effect.succeed(null),
    });
    settling = yield* settlingOf({
      stateDir: rig.stateDir,
      runs: recorded,
      views,
      tasks: [],

      protect: [],
    });
    return { at };
  });

  test("a follow-up's open merge request keeps the checkout its superseded predecessor shared", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* sharedCheckout("open");

        const pruned = yield* prune();
        expect(pruned).toHaveLength(1);
        expect(pruned[0]).toStartWith("kept wt · ");
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("worktree remove"))),
        ).toBe(false);
        expect(
          Arr.some(yield* asked(), (command) => pipe_(command, Str.startsWith("branch -d"))),
        ).toBe(false);
      }),
    ));

  test("a shared checkout whose merge request the forge read merged goes, saying it merged", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* sharedCheckout("merged");

        expect(yield* prune()).toEqual(["♻ removed wt · merged in mk/support!279"]);
      }),
    ));

  for (const taskless of [false, true]) {
    for (const answer of ["closed", "unknown", "board-failed"]) {
      test(`owed ${taskless ? "virtual" : "recorded"} Task keeps its checkout with ${answer} evidence and a deleted remote branch`, () =>
        runOnPath(
          Effect.gen(function* () {
            const { at } = yield* sharedCheckout("open");
            yield* settledGit({ "ls-remote --heads origin": "" });
            recorded = [{ ...recorded[1]!, task: taskless ? null : SHARED_TASK.id }];
            if (answer === "unknown") {
              yield* recordDisposition(recorded[0]!.dir, {
                at: "2026-09-14T09:40:00Z",
                by: "mk",
                kind: "superseded",
                ref: "a later attempt",
                note: null,
              });
            }
            yield* forgeAnswered(
              answer === "closed"
                ? '{"gitlab.cego.dk/mk/support!279":{"state":"closed","read":"2026-09-14T10:00:00Z"}}'
                : '{"gitlab.cego.dk/mk/support!279":{"read":"2026-09-14T10:00:00Z"}}',
            );
            const views =
              answer === "board-failed"
                ? null
                : yield* buildBoard({
                    env: readEnv({
                      COLLIE_STATE_DIR: rig.stateDir,
                      COLLIE_CWD: rig.projectDir,
                    }),
                    runs: recorded,
                    tasks: [SHARED_TASK],
                    registered: [],
                    proposals: [],
                    now: AFTER_ENDING,
                    head: () => Effect.succeed(null),
                  });
            settling = yield* settlingOf({
              stateDir: rig.stateDir,
              runs: recorded,
              views,
              tasks: [],

              protect: [],
            });
            const lines = yield* prune();
            expect(lines).toHaveLength(1);
            expect(lines[0]).toStartWith("kept wt · ");
            expect((yield* asked()).includes(`worktree remove ${at}`)).toBe(false);
          }),
        ));
    }
  }

  test("a Task abandoned on its leading Run gives up its checkout", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* sharedCheckout("open", true);

        expect(yield* prune()).toEqual(["♻ removed wt · abandoned, as recorded"]);
      }),
    ));

  test("a Collie checkout whose branch was switched is judged, and removed, as it is now", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const at = yield* collieWorktree("wt");
        const made = recorded[0]!.worktree!.made_at!;
        listedCheckouts = [{ branch: "other", path: at }];
        const when = DateTime.toDateUtc(DateTime.makeUnsafe(made));
        yield* fs.utimes(`${at}/.git`, when, when);
        yield* settledGit();
        settling = {
          ...settling,
          landedOn: new Map([
            [onBranch(rig.projectDir, "other"), { why: "merged in !15", heads: [] }],
          ]),
        };

        expect(yield* prune()).toEqual(["♻ removed other · merged in !15"]);
        expect(yield* asked()).toContain("branch -d -- other");
      }),
    ));

  test("a remote named other than origin settles a branch it no longer has", () =>
    runOnPath(
      Effect.gen(function* () {
        yield* collieWorktree("wt");
        yield* settledGit({
          "rev-parse --abbrev-ref --symbolic-full-name @{u}": "",
          remote: "gitlab",
          "ls-remote --heads gitlab": "",
        });

        expect(yield* prune()).toEqual(["♻ removed wt · its remote branch is gone"]);
        expect(yield* asked()).toContain("ls-remote --heads gitlab wt");
      }),
    ));

  test("a Renovate clone no Run uses and no checkout is left of goes; one a Run used stays", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = `${rig.stateDir}/renovate-repositories`;
        const repository = "gitlab.example/group/kept";
        const used = `${root}/${Bun.hash(repository).toString(16)}`;
        const unused = `${root}/abc`;
        for (const clone of [used, unused]) {
          yield* fs.makeDirectory(clone, { recursive: true });
        }
        yield* fakeGitAnswering({ "worktree list --porcelain": String.raw`worktree $PWD\n` });
        const runs = [
          runFacts({
            id: "r-renovate",
            settled: {
              inputs: { repository },
              strategies: { repository: "gitlab-repository" },
            },
          }),
        ];

        const report = yield* sweep(
          [renovateClonesSweeper(rig.stateDir, runs)],
          rig.stateDir,
          "host",
        );
        expect(Arr.map(report.remove, (item) => item.target)).toEqual([unused]);
        expect(report.keep).toEqual([
          {
            kind: "renovate-clone",
            target: used,
            reason: "a Run with a row cut a checkout from it",
          },
        ]);
        expect(yield* fs.exists(unused)).toBe(false);
      }),
    ));

  const failedRunsTree = Effect.fn("worktreeTest.failedRunsTree")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const tree = `${rig.stateDir}/measurements/trees/run-failed/base-abc`;
    yield* fs.makeDirectory(tree, { recursive: true });
    yield* fs.writeFileString(`${tree}/bench.ts`, "");
    yield* fakeGitAnswering({
      "rev-parse --path-format=absolute --git-common-dir": `${rig.projectDir}/.git\\n`,
      "--git-dir": "",
    });
    const sweeper = measurementTreesSweeper(rig.stateDir, [
      runFacts({ id: "run-failed", state: "failed" }),
    ]);
    return { tree, sweeper };
  });
  const machineLock = () => `${rig.stateDir}/measurements/machine.lock`;
  const whileMeasuring = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    withLock(machineLock(), Effect.die("the test could not take the Machine lock"), effect);
  const RUNNING = "a Measurement is running on this Machine";

  test("a running Measurement keeps a failed Run's tree from a sweep; once it ends the tree goes", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { tree, sweeper } = yield* failedRunsTree();

        const during = yield* whileMeasuring(sweep([sweeper], rig.stateDir, "host"));
        expect(during.remove).toEqual([]);
        expect(during.keep).toEqual([{ kind: "measurement-tree", target: tree, reason: RUNNING }]);
        expect(yield* fs.exists(tree)).toBe(true);

        const after = yield* sweep([sweeper], rig.stateDir, "host");
        expect(Arr.map(after.remove, (item) => item.target)).toEqual([tree]);
        expect(yield* fs.exists(tree)).toBe(false);
        expect(yield* asked()).toContain(`--git-dir ${rig.projectDir}/.git worktree prune`);
      }),
    ));

  test("a Measurement that starts between judging and removing keeps the judged tree", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { tree, sweeper } = yield* failedRunsTree();
        const judged = yield* sweeper.judge;
        expect(Arr.map(judged.remove, (item) => item.target)).toEqual([tree]);

        expect(yield* whileMeasuring(sweeper.remove(judged.remove[0]!))).toEqual({ kept: RUNNING });
        expect(yield* fs.exists(tree)).toBe(true);
      }),
    ));

  test("a dry run while a Measurement runs lists the tree as kept, not to remove", () =>
    runOnPath(
      Effect.gen(function* () {
        const { tree, sweeper } = yield* failedRunsTree();

        const judged = yield* whileMeasuring(sweeper.judge);
        expect(judged.remove).toEqual([]);
        expect(judged.keep).toEqual([{ kind: "measurement-tree", target: tree, reason: RUNNING }]);
      }),
    ));

  test("a Machine lock left by a dead Measurement keeps no tree", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { tree, sweeper } = yield* failedRunsTree();
        const gone = Bun.spawn(["true"]);
        yield* Effect.promise(() => gone.exited);
        yield* fs.writeFileString(machineLock(), `{"pid":${gone.pid},"start":null}\n`);

        const report = yield* sweep([sweeper], rig.stateDir, "host");
        expect(Arr.map(report.remove, (item) => item.target)).toEqual([tree]);
        expect(yield* fs.exists(tree)).toBe(false);
      }),
    ));

  const asRecord = flow(
    Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
    Result.getOrThrow,
  );

  const servedLeftover = (worktreePath: string, state: Stopped["state"]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const terminalId = yield* liveAgent("1-5", worktreePath);
      const agents = `${rig.stateDir}/agents/run-wt`;
      yield* fs.makeDirectory(agents, { recursive: true });
      yield* recordLaunch({
        agent: "impl-1-5",
        output: `${agents}/implement.json`,
        reused: false,
        runId: "run-wt",
        operation: "implement",
        role: "implementer",
        workflow: "implement",
        harness: "served",
        terminalId,
      });
      const control = `${rig.stateDir}/compaction/impl-1-5`;
      yield* fs.makeDirectory(control, { recursive: true });
      yield* fs.writeFileString(
        `${control}/control.json`,
        asRecord({
          agent: "impl-1-5",
          harness: "served",
          cwd: worktreePath,
          dir: control,
          endpoint: "ws://127.0.0.1:1",
          pid: process.pid,
          command: "bun",
          started: null,
          attempt: null,
        }),
      );
      const stops: Array<{ agent: string; tabClosed: boolean }> = [];
      const ports: CompactionPorts = {
        served: {
          gate: Effect.void,
          install: () => Effect.succeed({ args: [] }),
          request: () => Effect.die("unused"),
          poll: () => Effect.die("unused"),
          usage: () => Effect.die("unused"),
          stop: (target) =>
            Effect.gen(function* () {
              const cmds = yield* rig.cmds().pipe(
                Effect.orElseSucceed(() => {
                  const none: ReadonlyArray<string> = [];
                  return none;
                }),
              );
              stops.push({ agent: target.agent, tabClosed: cmds.includes("terminal.kill") });
              const returned: Stopped = {
                state,
                turns: [{ thread: "th-1", turn: "tu-1", transcript: null }],
                reason: state === "quiet" ? null : "turn tu-1 still running after 30s",
                signalled: [],
                left: [],
                noted: [],
              };
              return returned;
            }),
        },
      };
      return { stops, ports, terminalId };
    });

  const pruneWith = (ports: CompactionPorts) =>
    pruneWorktrees({
      herdr: new Herdr(rig.pluginEnv()),
      stateDir: rig.stateDir,
      runs: recorded,
      registered,
      cwd: rig.projectDir,
      settling,
      ports,
    });

  test("the worktree sweep stops a finished Run's Quiet agent before it kills its core terminal", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt", { panes: ["1-5"] });
        const { stops, ports } = yield* servedLeftover(worktreePath, "quiet");
        yield* settledGit();
        yield* mergedMr();

        expect(yield* pruneWith(ports)).toEqual(["♻ removed wt · merged in !14"]);
        expect(stops).toEqual([{ agent: "impl-1-5", tabClosed: false }]);
        expect(yield* killedTerminals()).toEqual([registered[0]!.paneId]);
        const log = yield* (yield* FileSystem.FileSystem).readFileString(
          `${rig.stateDir}/agents/run-wt/agents.log`,
        );
        expect(log).toContain(`impl-1-5 ended: its checkout ${worktreePath} was removed`);
      }),
    ));

  test("the worktree sweep preserves a replacement terminal under the same agent name", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt", { panes: ["1-5"] });
        const { ports } = yield* servedLeftover(worktreePath, "quiet");
        yield* rig.dropAgent("impl-1-5");
        const before = (yield* killedTerminals()).length;
        const replacement = yield* rig.addAgent("impl-1-5", worktreePath, { run: "other-run" });
        yield* settledGit();
        yield* mergedMr();

        expect(yield* pruneWith(ports)).toEqual(["kept wt · an agent is working in it"]);
        expect((yield* killedTerminals()).slice(before)).toEqual([]);
        expect(
          Arr.map(yield* new Herdr(rig.pluginEnv()).agentList(), (agent) => agent.terminalId),
        ).toContain(replacement);
      }),
    ));

  test("the worktree sweep keeps a finished Run's agent that is not Quiet", () =>
    runOnPath(
      Effect.gen(function* () {
        const worktreePath = yield* collieWorktree("wt", { panes: ["1-5"] });
        const { stops, ports } = yield* servedLeftover(worktreePath, "acknowledged");
        yield* settledGit();
        yield* mergedMr();

        expect(yield* pruneWith(ports)).toEqual([
          "♻ removed wt · merged in !14 · 1 agent(s) left running",
        ]);
        expect(Arr.map(stops, (one) => one.agent)).toEqual(["impl-1-5"]);
        expect(yield* rig.cmds()).not.toContain("terminal.kill");
      }),
    ));

  const CACHE_TAG = "Signature: 8a477f597d28d172789f06886806bc55\n# a Cargo target\n";

  const cachedCheckout = Effect.fn("worktreeTest.cachedCheckout")(function* (
    name: string,
    over: Partial<RunFacts> = {},
  ) {
    const fs = yield* FileSystem.FileSystem;
    const repo = `${rig.root}/repos/${name}`;
    const checkout = `${rig.root}/checkouts/${name}`;
    const git = (cwd: string, ...args: Array<string>) =>
      shell("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], cwd);
    yield* fs.makeDirectory(`${repo}/crate`, { recursive: true });
    yield* git(repo, "init", "-q");
    yield* fs.writeFileString(`${repo}/.gitignore`, "target/\nnode_modules/\n");
    yield* fs.writeFileString(`${repo}/crate/lib.rs`, "fn main() {}\n");
    yield* git(repo, "add", ".");
    yield* git(repo, "commit", "-q", "-m", "init");
    expect((yield* git(repo, "worktree", "add", "-q", "-b", name, checkout)).code).toBe(0);
    const cache = `${checkout}/crate/target`;
    yield* fs.makeDirectory(`${cache}/debug`, { recursive: true });
    yield* fs.writeFileString(`${cache}/CACHEDIR.TAG`, CACHE_TAG);
    yield* fs.writeFileString(`${cache}/debug/out`, Str.repeat(4096)("x"));
    const untagged = `${checkout}/node_modules`;
    yield* fs.makeDirectory(untagged);
    yield* fs.writeFileString(`${untagged}/CACHEDIR.TAG`, "not a signature\n");
    const made = yield* fs.stat(`${checkout}/.git`);
    const run = runFacts({
      id: `run-${name}`,
      state: "failed",
      cwd: checkout,
      worktree: {
        path: checkout,
        branch: name,
        managed_by: "git",
        workspace_id: null,
        created_by_collie: true,
        created_branch: true,
        created_on: null,
        made_at: Option.getOrNull(made.mtime)?.getTime() ?? null,
        root_tab_id: null,
        root_pane_id: null,
      },
      ...over,
    });
    return { checkout, cache, untagged, run };
  });

  test("a sweep removes the build cache only from a checkout Collie made, and never an untagged directory", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const ours = yield* cachedCheckout("ours");
        const theirs = yield* cachedCheckout("theirs");
        const runs = [
          ours.run,
          { ...theirs.run, worktree: { ...theirs.run.worktree!, created_by_collie: false } },
        ];

        const report = yield* sweep(
          [buildCachesSweeper(Effect.succeed(runs))],
          rig.stateDir,
          "host",
        );
        expect(Arr.map(report.remove, (item) => [item.kind, item.target])).toEqual([
          ["build-cache", ours.cache],
        ]);
        expect(report.remove[0]?.bytes).toBeGreaterThanOrEqual(4096);
        expect(report.keep).toEqual([]);
        expect(yield* fs.exists(ours.cache)).toBe(false);
        expect(yield* fs.exists(`${ours.checkout}/crate/lib.rs`)).toBe(true);
        expect(yield* fs.exists(ours.untagged)).toBe(true);
        expect(yield* fs.exists(theirs.cache)).toBe(true);
      }),
    ));

  test("a Run that comes to work in the checkout between judging and removing keeps its build cache", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { checkout, cache, run } = yield* cachedCheckout("late");
        const runs: Array<RunFacts> = [run];
        const sweeper = buildCachesSweeper(Effect.succeed(runs));

        const judged = yield* sweeper.judge;
        expect(judged.remove).toEqual([
          {
            kind: "build-cache",
            target: cache,
            bytes: judged.remove[0]?.bytes ?? 0,
            reason: "no live Run works in this checkout",
          },
        ]);
        runs.push(runFacts({ id: "run-came", state: "running", cwd: checkout }));

        expect(yield* sweeper.remove(judged.remove[0]!)).toEqual({
          kept: "run-came still works in this checkout",
        });
        expect(yield* fs.exists(cache)).toBe(true);
      }),
    ));

  test("a build cache a Live Run keeps is not listed again while its checkout and Run are unchanged", () =>
    runOnPath(
      Effect.gen(function* () {
        const { checkout, cache, run } = yield* cachedCheckout("kept");
        const runs = [run, runFacts({ id: "run-live", state: "running", cwd: checkout })];
        const kept = keptVerdicts();

        const first = yield* buildCachesSweeper(Effect.succeed(runs), kept).judge;
        expect(first).toEqual({
          remove: [],
          keep: [
            { kind: "build-cache", target: cache, reason: "run-live still works in this checkout" },
          ],
        });
        yield* fakeGitAnswering({});

        expect(yield* buildCachesSweeper(Effect.succeed(runs), kept).judge).toEqual(first);
        expect(yield* asked()).toEqual([]);
      }),
    ));

  test("a Live Run ending in a checkout makes its build cache judged afresh on the next sweep", () =>
    runOnPath(
      Effect.gen(function* () {
        const { checkout, cache, run } = yield* cachedCheckout("ending");
        const live = runFacts({ id: "run-live", state: "running", cwd: checkout });
        const kept = keptVerdicts();
        const clock = yield* TestClock.make();
        const judge = (runs: ReadonlyArray<RunFacts>) =>
          buildCachesSweeper(Effect.succeed(runs), kept).judge.pipe(
            Effect.provideService(Clock.Clock, clock),
          );
        const first = yield* judge([run, live]);
        expect(first.keep).toEqual([
          { kind: "build-cache", target: cache, reason: "run-live still works in this checkout" },
        ]);
        yield* fakeGitAnswering({ "ls-files": String.raw`crate/target/\000` });
        expect(yield* judge([run, live])).toEqual(first);
        expect(yield* asked()).toEqual([]);

        const ended = yield* judge([run, { ...live, state: "succeeded" }]);
        expect(yield* askedIn()).toEqual([
          {
            cwd: checkout,
            command: "ls-files -z --others --ignored --exclude-standard --directory",
          },
        ]);
        expect(Arr.map(ended.remove, (item) => [item.target, item.reason])).toEqual([
          [cache, "no live Run works in this checkout"],
        ]);
        expect(ended.keep).toEqual([]);
      }),
    ));

  test("a checkout with no build cache is not listed again while it is unchanged", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { cache, run } = yield* cachedCheckout("bare");
        yield* fs.remove(cache, { recursive: true });
        const kept = keptVerdicts();
        yield* buildCachesSweeper(Effect.succeed([run]), kept).judge;
        yield* fakeGitAnswering({});

        expect(yield* buildCachesSweeper(Effect.succeed([run]), kept).judge).toEqual({
          remove: [],
          keep: [],
        });
        expect(yield* asked()).toEqual([]);
      }),
    ));

  test("a build cache is judged afresh after git could not list it", () =>
    runOnPath(
      Effect.gen(function* () {
        const { cache, run } = yield* cachedCheckout("unreadable-cache");
        const kept = keptVerdicts();
        const sweeper = buildCachesSweeper(Effect.succeed([run]), kept);
        yield* fakeGitAnswering({}, { "ls-files": "index temporarily unreadable" });
        expect((yield* sweeper.judge).remove).toEqual([]);
        yield* fakeGitAnswering({ "ls-files": String.raw`crate/target/\000` });

        expect(Arr.map((yield* sweeper.judge).remove, (item) => item.target)).toEqual([cache]);
      }),
    ));

  const listsAgents = () =>
    Effect.map(
      rig.calls(),
      (calls) => Arr.filter(calls, (call) => call.cmd === "terminal.list").length,
    );

  const home = () => join(rig.root, "home");

  const settledGitAwayFromHome = (overrides: Record<string, string> = {}) => {
    const { "worktree list --porcelain": listing, ...answers } = settledAnswers(overrides);
    return fakeGitAnswering(
      answers,
      {},
      {
        "worktree list --porcelain": `[ "$PWD" = "${home()}" ] && exit 128; printf '%b' "${listing}"`,
      },
    );
  };

  const keptWorktree = Effect.fn("worktreeTest.keptWorktree")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const at = yield* collieWorktree("wt");
    const gitDir = `${rig.projectDir}/.git/worktrees/wt`;
    const ref = `${rig.projectDir}/.git/refs/heads/wt`;
    yield* fs.makeDirectory(gitDir, { recursive: true });
    yield* fs.makeDirectory(`${rig.projectDir}/.git/refs/heads`, { recursive: true });
    yield* fs.makeDirectory(home(), { recursive: true });
    yield* fs.writeFileString(`${gitDir}/HEAD`, "ref: refs/heads/wt\n");
    yield* fs.writeFileString(`${gitDir}/commondir`, "../..\n");
    yield* fs.writeFileString(ref, "1111111111111111111111111111111111111111\n");
    yield* settledGitAwayFromHome({ "status --porcelain": " M src/a.ts" });
    yield* mergedMr();
    return { at, gitDir, ref };
  });

  const judgedAgain = (
    kept: ReturnType<typeof keptVerdicts>,
    from: { cwd?: string; herdr?: Herdr } = {},
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(gitLog(), { force: true });
      const agentLists = yield* listsAgents();
      const judged = yield* worktreesSweeper({
        herdr: from.herdr ?? new Herdr(rig.pluginEnv()),
        stateDir: rig.stateDir,
        runs: recorded,
        registered,
        cwd: from.cwd ?? home(),
        settling: Effect.sync(() => settling),
        kept,
      }).judge;
      return {
        judged,
        git: Arr.filter(yield* askedIn(), (call) => call.cwd !== home()),
        agentLists: (yield* listsAgents()) - agentLists,
      };
    });

  test("a worktree kept last time whose stamp has not moved is not judged again", () =>
    runOnPath(
      Effect.gen(function* () {
        const { at } = yield* keptWorktree();
        const kept = keptVerdicts();

        const first = yield* judgedAgain(kept);
        expect(first.judged.keep).toEqual([
          { kind: "worktree", target: at, reason: "uncommitted changes" },
        ]);
        expect(first.git.length).toBeGreaterThan(0);

        const second = yield* judgedAgain(kept);
        expect(second.judged).toEqual(first.judged);
        expect(second.git).toEqual([]);
        expect(second.agentLists).toBe(0);
      }),
    ));

  test("a kept worktree whose HEAD moved, or whose keep is past the recheck limit, is judged again", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { at, gitDir } = yield* keptWorktree();
        const kept = keptVerdicts();
        yield* judgedAgain(kept);
        yield* fs.writeFileString(`${gitDir}/HEAD`, "ref: refs/heads/other\n");
        yield* settledGitAwayFromHome();

        const moved = yield* judgedAgain(kept);
        expect(moved.judged.remove).toEqual([
          { kind: "worktree", target: at, bytes: expect.any(Number), reason: "merged in !14" },
        ]);

        const expiring = keptVerdicts(0);
        yield* settledGitAwayFromHome({ "status --porcelain": " M src/a.ts" });
        yield* judgedAgain(expiring);
        yield* settledGitAwayFromHome();
        expect((yield* judgedAgain(expiring)).judged.remove).toEqual([
          { kind: "worktree", target: at, bytes: expect.any(Number), reason: "merged in !14" },
        ]);
      }),
    ));

  test("a kept worktree is judged again when the branch it has checked out moves", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { at, ref } = yield* keptWorktree();
        const kept = keptVerdicts();
        yield* judgedAgain(kept);
        yield* fs.writeFileString(ref, "2222222222222222222222222222222222222222\n");
        yield* settledGitAwayFromHome();

        expect((yield* judgedAgain(kept)).judged.remove).toEqual([
          { kind: "worktree", target: at, bytes: expect.any(Number), reason: "merged in !14" },
        ]);
      }),
    ));

  test("a kept worktree is judged again when the branch its branch points to moves", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { at, ref } = yield* keptWorktree();
        const base = `${rig.projectDir}/.git/refs/heads/base`;
        yield* fs.writeFileString(ref, "ref: refs/heads/base\n");
        yield* fs.writeFileString(base, "1111111111111111111111111111111111111111\n");
        const kept = keptVerdicts();
        yield* judgedAgain(kept);
        yield* fs.writeFileString(base, "2222222222222222222222222222222222222222\n");
        yield* settledGitAwayFromHome();

        expect((yield* judgedAgain(kept)).judged.remove).toEqual([
          { kind: "worktree", target: at, bytes: expect.any(Number), reason: "merged in !14" },
        ]);
      }),
    ));

  test("a kept worktree is judged again when the worktree's own ref its branch points to moves", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { at, gitDir, ref } = yield* keptWorktree();
        const own = `${gitDir}/refs/worktree/base`;
        yield* fs.makeDirectory(`${gitDir}/refs/worktree`, { recursive: true });
        yield* fs.writeFileString(ref, "ref: refs/worktree/base\n");
        yield* fs.writeFileString(own, "1111111111111111111111111111111111111111\n");
        const kept = keptVerdicts();
        yield* judgedAgain(kept);
        yield* fs.writeFileString(own, "2222222222222222222222222222222222222222\n");
        yield* settledGitAwayFromHome();

        expect((yield* judgedAgain(kept)).judged.remove).toEqual([
          { kind: "worktree", target: at, bytes: expect.any(Number), reason: "merged in !14" },
        ]);
      }),
    ));

  test("a kept worktree is judged again when the main worktree's ref its branch points to through the alias moves", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { at, ref } = yield* keptWorktree();
        const main = `${rig.projectDir}/.git/refs/worktree/base`;
        yield* fs.makeDirectory(`${rig.projectDir}/.git/refs/worktree`, { recursive: true });
        yield* fs.writeFileString(ref, "ref: main-worktree/refs/worktree/base\n");
        yield* fs.writeFileString(main, "1111111111111111111111111111111111111111\n");
        const kept = keptVerdicts();
        yield* judgedAgain(kept);
        yield* fs.writeFileString(main, "2222222222222222222222222222222222222222\n");
        yield* settledGitAwayFromHome();

        expect((yield* judgedAgain(kept)).judged.remove).toEqual([
          { kind: "worktree", target: at, bytes: expect.any(Number), reason: "merged in !14" },
        ]);
      }),
    ));

  test("a kept worktree is judged again when another worktree's own ref its branch points to through the alias moves", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { at, ref } = yield* keptWorktree();
        const other = `${rig.projectDir}/.git/worktrees/other/refs/worktree/base`;
        yield* fs.makeDirectory(`${rig.projectDir}/.git/worktrees/other/refs/worktree`, {
          recursive: true,
        });
        yield* fs.writeFileString(ref, "ref: worktrees/other/refs/worktree/base\n");
        yield* fs.writeFileString(other, "1111111111111111111111111111111111111111\n");
        const kept = keptVerdicts();
        yield* judgedAgain(kept);
        yield* fs.writeFileString(other, "2222222222222222222222222222222222222222\n");
        yield* settledGitAwayFromHome();

        expect((yield* judgedAgain(kept)).judged.remove).toEqual([
          { kind: "worktree", target: at, bytes: expect.any(Number), reason: "merged in !14" },
        ]);
      }),
    ));

  test("a kept worktree the host itself runs in is not listed again while unmoved", () =>
    runOnPath(
      Effect.gen(function* () {
        const { at } = yield* keptWorktree();
        const kept = keptVerdicts();
        expect((yield* judgedAgain(kept, { cwd: at })).judged.keep).toEqual([
          { kind: "worktree", target: at, reason: "uncommitted changes" },
        ]);

        const second = yield* judgedAgain(kept, { cwd: at });
        expect(second.judged.keep).toEqual([
          { kind: "worktree", target: at, reason: "uncommitted changes" },
        ]);
        expect(second.git).toEqual([]);
      }),
    ));

  test("a remembered keep is still reported when a sibling's listing finds core unreadable", () =>
    runOnPath(
      Effect.gen(function* () {
        const { at } = yield* keptWorktree();
        const kept = keptVerdicts();
        yield* judgedAgain(kept);
        const sibling = yield* collieWorktree("wt2");
        recorded = [...Arr.takeRight(recorded, 1), ...Arr.dropRight(recorded, 1)];
        yield* settledGitAwayFromHome({ "status --porcelain": " M src/a.ts" });

        const { judged } = yield* judgedAgain(kept, { herdr: new UnreadableCore(rig.pluginEnv()) });
        expect(judged.remove).toEqual([]);
        expect(judged.keep).toHaveLength(2);
        expect(judged.keep).toContainEqual({
          kind: "worktree",
          target: at,
          reason: "uncommitted changes",
        });
        expect(judged.keep).toContainEqual({
          kind: "worktree",
          target: sibling,
          reason: "could not ask core what is live",
        });
      }),
    ));

  const runCheckoutGit = (checkout: string, outside: string | null) =>
    fakeGitAnswering({
      "rev-parse --path-format=absolute --git-dir": `${checkout}/.git\\n`,
      "rev-parse --path-format=absolute --git-common-dir": `${checkout}/.git\\n`,
      "worktree list --porcelain -z":
        `worktree ${checkout}\\0HEAD abc\\0\\0` +
        (outside === null ? "" : `worktree ${outside}\\0HEAD abc\\0\\0`),
    });

  const settledRunWithCheckout = Effect.fn("worktreeTest.settledRunWithCheckout")(function* (
    nested = "",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const dir = join(rig.root, "runs", "run-co");
    const checkout = join(dir, "repo");
    const elsewhere = join(rig.root, "elsewhere");
    for (const at of nested === "" ? [checkout] : [checkout, join(checkout, nested)]) {
      yield* fs.makeDirectory(`${at}/.git`, { recursive: true });
      yield* fs.writeFileString(`${at}/.git/HEAD`, "ref: refs/heads/main\n");
    }
    yield* fs.makeDirectory(elsewhere, { recursive: true });
    yield* runCheckoutGit(checkout, elsewhere);
    const run = runFacts({
      id: "run-co",
      dir,
      state: "succeeded",
      finished: "2026-09-14T11:00:00Z",
    });
    return { run, checkout, dir, elsewhere };
  });

  const judgeRunCheckouts = (run: RunFacts, kept: ReturnType<typeof keptVerdicts>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(gitLog(), { force: true });
      const agentLists = yield* listsAgents();
      const judged = yield* runCheckoutsSweeper({
        runs: [run],
        sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
        kept,
      }).judge;
      return { judged, git: yield* asked(), agentLists: (yield* listsAgents()) - agentLists };
    });

  test("a settled Run's checkouts kept last time are neither walked nor judged again while unmoved", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { run, checkout, dir } = yield* settledRunWithCheckout();
        const kept = keptVerdicts();
        const reason = `a checkout of it outside run-co still uses it (${join(rig.root, "elsewhere")})`;

        const first = yield* judgeRunCheckouts(run, kept);
        expect(first.judged).toEqual({
          remove: [],
          keep: [{ kind: "run-checkout", target: checkout, reason }],
        });
        expect(first.git.length).toBeGreaterThan(0);

        yield* fs.makeDirectory(`${dir}/later/.git`, { recursive: true });
        const second = yield* judgeRunCheckouts(run, kept);
        expect(second.judged).toEqual(first.judged);
        expect(second.git).toEqual([]);
        expect(second.agentLists).toBe(0);

        const rechecked = yield* judgeRunCheckouts(run, keptVerdicts(0));
        expect(Arr.map(rechecked.judged.keep, (one) => one.target).sort()).toEqual(
          [checkout, `${dir}/later`].sort(),
        );
      }),
    ));

  test("a settled Run whose checkout is kept for one inside it is not walked again while both are unmoved", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { run, checkout, dir } = yield* settledRunWithCheckout("inner");
        const kept = keptVerdicts();
        const first = yield* judgeRunCheckouts(run, kept);
        expect(first.judged.keep).toContainEqual({
          kind: "run-checkout",
          target: checkout,
          reason: `a checkout inside it is kept (${join(checkout, "inner")})`,
        });

        yield* fs.makeDirectory(`${dir}/later/.git`, { recursive: true });
        const second = yield* judgeRunCheckouts(run, kept);
        expect(second.judged).toEqual(first.judged);
        expect(second.git).toEqual([]);
      }),
    ));

  test("a Run checkout once judged removable is not kept again when its old stamp comes back", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { run, checkout } = yield* settledRunWithCheckout();
        const kept = keptVerdicts();
        yield* judgeRunCheckouts(run, kept);
        yield* fs.writeFileString(`${checkout}/.git/HEAD`, "ref: refs/heads/gone\n");
        yield* runCheckoutGit(checkout, null);
        const removable = [
          {
            kind: "run-checkout",
            target: checkout,
            bytes: expect.any(Number),
            reason: "run-co has ended and none of its agents is open",
          },
        ];
        expect((yield* judgeRunCheckouts(run, kept)).judged.remove).toEqual(removable);

        yield* fs.writeFileString(`${checkout}/.git/HEAD`, "ref: refs/heads/main\n");
        expect((yield* judgeRunCheckouts(run, kept)).judged.remove).toEqual(removable);
      }),
    ));

  test("a Run checkout kept for a checkout inside it is kept no longer than that one", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { run, checkout } = yield* settledRunWithCheckout("inner");
        const inner = join(checkout, "inner");
        const kept = keptVerdicts();
        const aged = (by: number) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            const entry = kept.checkouts.get(inner)!;
            kept.checkouts.set(inner, { ...entry, until: now + by });
          });
        yield* judgeRunCheckouts(run, kept);
        yield* aged(60_000);
        yield* fs.writeFileString(`${checkout}/.git/HEAD`, "ref: refs/heads/moved\n");
        expect((yield* judgeRunCheckouts(run, kept)).judged.keep).toEqual([
          { kind: "run-checkout", target: inner, reason: expect.any(String) },
          {
            kind: "run-checkout",
            target: checkout,
            reason: `a checkout inside it is kept (${inner})`,
          },
        ]);

        yield* aged(-1);
        yield* runCheckoutGit(checkout, null);
        expect(
          Arr.map((yield* judgeRunCheckouts(run, kept)).judged.remove, (one) => one.target),
        ).toEqual([inner, checkout]);
      }),
    ));

  const idsLapsing = (
    count: number,
    fromMs: number,
    toMs: number,
    pathOf = (id: string) => `${join(rig.root, "runs", id)}/repo`,
  ) =>
    Arr.take(
      Arr.filter(
        Arr.map(Arr.range(1, 50_000), (n) => `run-${n}`),
        (id) => {
          const phase = Number(BigInt(Bun.hash(pathOf(id))) % 1_800_000n);
          return phase >= fromMs && phase < toMs;
        },
      ),
      count,
    );

  const checkoutsListed = () =>
    Effect.map(askedIn(), (asked) =>
      Arr.dedupe(
        Arr.map(
          Arr.filter(asked, (call) => pipe_(call.command, Str.startsWith("worktree list"))),
          (call) => call.cwd,
        ),
      ),
    );

  const keptRuns = (ids: ReadonlyArray<string>, repos: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const elsewhere = join(rig.root, "elsewhere");
      yield* fs.makeDirectory(elsewhere, { recursive: true });
      yield* fakeGitAnswering({
        "rev-parse --path-format=absolute --git-dir": String.raw`$PWD/.git\n`,
        "rev-parse --path-format=absolute --git-common-dir": String.raw`$PWD/.git\n`,
        "worktree list --porcelain -z": `worktree $PWD\\0HEAD abc\\0\\0worktree ${elsewhere}\\0HEAD abc\\0\\0`,
      });
      return yield* Effect.forEach(ids, (id) =>
        Effect.gen(function* () {
          const dir = join(rig.root, "runs", id);
          for (const repo of repos) {
            yield* fs.makeDirectory(`${dir}/${repo}/.git`, { recursive: true });
            yield* fs.writeFileString(`${dir}/${repo}/.git/HEAD`, "ref: refs/heads/main\n");
          }
          return runFacts({
            id,
            dir,
            state: "succeeded",
            finished: "2026-09-14T11:00:00Z",
          });
        }),
      );
    });

  test("sixty keeps remembered in one pass are rechecked over the next three sweeps, at most half in any however their ids hash, then every full 30 minutes", () =>
    runOnPath(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const runs = yield* keptRuns(idsLapsing(60, 0, 9 * 60_000), ["repo"]);
          const clock = yield* TestClock.make();
          const kept = keptVerdicts();
          const sweep = Effect.gen(function* () {
            yield* fs.remove(gitLog(), { force: true });
            const judged = yield* runCheckoutsSweeper({
              runs,
              sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
              kept,
            }).judge;
            expect(judged.keep.length).toBe(60);
            const listed = Arr.filter(yield* askedIn(), (call) =>
              pipe_(call.command, Str.startsWith("worktree list")),
            );
            return Arr.dedupe(Arr.map(listed, (call) => call.cwd));
          }).pipe(Effect.provideService(Clock.Clock, clock));

          const sweepTakes = 10_000;
          const sweepAt = (n: number) => n * (10 * 60_000 + sweepTakes);
          expect((yield* sweep).length).toBe(60);
          const lastRecheck = new Map<string, number>();
          const rechecked: Array<ReadonlyArray<string>> = [];
          for (const n of Arr.range(1, 7)) {
            yield* clock.adjust(sweepAt(n) - sweepAt(n - 1));
            const these = yield* sweep;
            rechecked.push(these);
            for (const cwd of these) {
              expect(sweepAt(n) - (lastRecheck.get(cwd) ?? -Infinity)).toBeGreaterThanOrEqual(
                30 * 60_000,
              );
              lastRecheck.set(cwd, sweepAt(n));
            }
          }
          expect(Math.max(...Arr.map(rechecked, (one) => one.length))).toBeLessThanOrEqual(30);
          expect(new Set(rechecked.slice(0, 3).flat()).size).toBe(60);
        }),
      ),
    ));

  test("a keep's first recheck is at its own time, whichever order keeps are remembered in", () =>
    runOnPath(
      Effect.gen(function* () {
        const runs = yield* keptRuns(["run-1", "run-2"], ["repo"]);
        const rememberIn = (order: ReadonlyArray<RunFacts>, clock: TestClock.TestClock) =>
          Effect.gen(function* () {
            const kept = keptVerdicts();
            yield* runCheckoutsSweeper({
              runs: order,
              sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
              kept,
            }).judge;
            return Arr.map(runs, (run) => [
              kept.runs.get(run.dir)?.until,
              kept.checkouts.get(`${run.dir}/repo`)?.until,
            ]);
          }).pipe(Effect.provideService(Clock.Clock, clock));
        expect(yield* rememberIn(Arr.reverse(runs), yield* TestClock.make())).toEqual(
          yield* rememberIn(runs, yield* TestClock.make()),
        );
      }),
    ));

  test("a Run checkout kept beside a removable one is rechecked a full 30 minutes apart", () =>
    runOnPath(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const [run] = yield* keptRuns(["run-1"], ["gone", "kept"]);
          const gitDir = String.raw`test "$(basename "$PWD")" = gone && exit 1; printf '%s/.git\n' "$PWD"`;
          const elsewhere = join(rig.root, "elsewhere");
          yield* fakeGitAnswering(
            {
              "worktree list --porcelain -z": `worktree $PWD\\0HEAD abc\\0\\0worktree ${elsewhere}\\0HEAD abc\\0\\0`,
            },
            {},
            {
              "rev-parse --path-format=absolute --git-dir": gitDir,
              "rev-parse --path-format=absolute --git-common-dir": gitDir,
            },
          );
          const clock = yield* TestClock.make();
          const kept = keptVerdicts();
          const sweepTakes = 10_000;
          const sweepAt = (n: number) => n * (10 * 60_000 + sweepTakes);
          const rechecks: Array<number> = [];
          for (const n of Arr.range(0, 9)) {
            yield* clock.adjust(sweepAt(n) - sweepAt(Math.max(0, n - 1)));
            yield* fs.remove(gitLog(), { force: true });
            const judged = yield* runCheckoutsSweeper({
              runs: [run!],
              sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
              kept,
            }).judge.pipe(Effect.provideService(Clock.Clock, clock));
            expect(Arr.map(judged.remove, (one) => one.target)).toEqual([`${run!.dir}/gone`]);
            if (
              Arr.some(
                yield* askedIn(),
                (call) =>
                  call.cwd === `${run!.dir}/kept` &&
                  pipe_(call.command, Str.startsWith("worktree list")),
              )
            ) {
              rechecks.push(sweepAt(n));
            }
          }
          const afterFirst = Arr.drop(rechecks, 1);
          expect(afterFirst.length).toBeGreaterThan(2);
          for (const [at, next] of Arr.zip(afterFirst, Arr.drop(afterFirst, 1))) {
            expect(next - at).toBeGreaterThanOrEqual(30 * 60_000);
          }
        }),
      ),
    ));

  test("sixty Runs of three kept checkouts each are walked, and their checkouts rechecked, over the next three sweeps, at most half in any", () =>
    runOnPath(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const runs = yield* keptRuns(
            Arr.map(Arr.range(1, 60), (n) => `run-${n}`),
            ["one", "two", "three"],
          );
          const clock = yield* TestClock.make();
          const kept = keptVerdicts();
          const sweep = Effect.gen(function* () {
            yield* fs.remove(gitLog(), { force: true });
            yield* runCheckoutsSweeper({
              runs,
              sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
              kept,
            }).judge;
            return Arr.dedupe(
              Arr.map(
                Arr.filter(yield* askedIn(), (call) =>
                  pipe_(call.command, Str.startsWith("worktree list")),
                ),
                (call) => call.cwd,
              ),
            );
          }).pipe(Effect.provideService(Clock.Clock, clock));
          expect((yield* sweep).length).toBe(180);
          for (const run of runs) {
            yield* fs.makeDirectory(`${run.dir}/four/.git`, { recursive: true });
            yield* fs.writeFileString(`${run.dir}/four/.git/HEAD`, "ref: refs/heads/main\n");
          }
          const walked: Array<ReadonlyArray<string>> = [];
          const rechecked: Array<ReadonlyArray<string>> = [];
          for (const _ of Arr.range(1, 3)) {
            yield* clock.adjust(10 * 60_000 + 10_000);
            const listed = yield* sweep;
            const found = Arr.filter(listed, (cwd) => pipe_(cwd, Str.endsWith("/four")));
            const old = Arr.filter(listed, (cwd) => !pipe_(cwd, Str.endsWith("/four")));
            walked.push(Arr.filter(found, (cwd) => !walked.flat().includes(cwd)));
            rechecked.push(old);
          }
          expect(Math.max(...Arr.map(walked, (one) => one.length))).toBeLessThanOrEqual(30);
          expect(new Set(walked.flat()).size).toBe(60);
          expect(Math.max(...Arr.map(rechecked, (one) => one.length))).toBeLessThanOrEqual(90);
          expect(new Set(rechecked.flat()).size).toBe(180);
        }),
      ),
    ));

  test("sixty kept checkouts of one Run are rechecked over the next three sweeps, at most half in any", () =>
    runOnPath(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const runs = yield* keptRuns(
            ["run-1"],
            Arr.map(Arr.range(1, 60), (n) => `checkout-${n}`),
          );
          const clock = yield* TestClock.make();
          const kept = keptVerdicts();
          const sweep = Effect.gen(function* () {
            yield* fs.remove(gitLog(), { force: true });
            yield* runCheckoutsSweeper({
              runs,
              sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
              kept,
            }).judge;
            return Arr.dedupe(
              Arr.map(
                Arr.filter(yield* askedIn(), (call) =>
                  pipe_(call.command, Str.startsWith("worktree list")),
                ),
                (call) => call.cwd,
              ),
            );
          }).pipe(Effect.provideService(Clock.Clock, clock));
          expect((yield* sweep).length).toBe(60);
          const rechecked: Array<ReadonlyArray<string>> = [];
          for (const _ of Arr.range(1, 3)) {
            yield* clock.adjust(10 * 60_000 + 10_000);
            rechecked.push(yield* sweep);
          }
          expect(Math.max(...Arr.map(rechecked, (one) => one.length))).toBeLessThanOrEqual(30);
          expect(new Set(rechecked.flat()).size).toBe(60);
        }),
      ),
    ));

  test("a keep's first recheck time does not move when an unrelated keep is remembered beside it", () =>
    runOnPath(
      Effect.gen(function* () {
        const runs = yield* keptRuns(["run-1", "run-2"], ["repo"]);
        const rememberIn = (some: ReadonlyArray<RunFacts>, clock: TestClock.TestClock) =>
          Effect.gen(function* () {
            const kept = keptVerdicts();
            yield* runCheckoutsSweeper({
              runs: some,
              sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
              kept,
            }).judge;
            return Arr.map(some, (run) => [
              kept.runs.get(run.dir)?.until,
              kept.checkouts.get(`${run.dir}/repo`)?.until,
            ]);
          }).pipe(Effect.provideService(Clock.Clock, clock));
        const alone = Arr.flatten(
          yield* Effect.forEach(runs, (run) =>
            Effect.flatMap(TestClock.make(), (clock) => rememberIn([run], clock)),
          ),
        );
        expect(yield* rememberIn(runs, yield* TestClock.make())).toEqual(alone);
      }),
    ));

  test("a kept checkout made a plain directory while its Run's walk is remembered is neither nominated nor removed", () =>
    runOnPath(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const [run] = yield* keptRuns(["run-1"], ["one", "two"]);
        const gitDir = String.raw`test -e .git || exit 1; printf '%s/.git\n' "$PWD"`;
        const elsewhere = join(rig.root, "elsewhere");
        yield* fakeGitAnswering(
          {
            "worktree list --porcelain -z": `worktree $PWD\\0HEAD abc\\0\\0worktree ${elsewhere}\\0HEAD abc\\0\\0`,
          },
          {},
          {
            "rev-parse --path-format=absolute --git-dir": gitDir,
            "rev-parse --path-format=absolute --git-common-dir": gitDir,
          },
        );
        const clock = yield* TestClock.make();
        const sweeper = runCheckoutsSweeper({
          runs: [run!],
          sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
          kept: keptVerdicts(),
        });
        const judge = sweeper.judge.pipe(Effect.provideService(Clock.Clock, clock));
        expect((yield* judge).remove).toEqual([]);

        const two = `${run!.dir}/two`;
        yield* fs.remove(`${two}/.git`, { recursive: true });
        yield* fs.writeFileString(`${two}/notes.txt`, "mine\n");
        expect((yield* judge).remove).toEqual([]);
        expect(
          yield* sweeper.remove({ kind: "run-checkout", target: two, bytes: 0, reason: "ended" }),
        ).toEqual({ kept: "it is not a checkout any more" });
        expect(yield* fs.readFileString(`${two}/notes.txt`)).toBe("mine\n");
      }),
    ));

  test("keeps two sweepers remember in one pass are rechecked at most half in any sweep between them", () =>
    runOnPath(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const early = idsLapsing(34, 0, 9 * 60_000);
          const late = idsLapsing(26, 20.5 * 60_000, 30 * 60_000);
          const few = yield* keptRuns(Arr.take(early, 8), ["repo"]);
          const many = yield* keptRuns([...Arr.drop(early, 8), ...late], ["repo"]);
          const clock = yield* TestClock.make();
          const kept = keptVerdicts();
          const sweep = Effect.gen(function* () {
            yield* fs.remove(gitLog(), { force: true });
            const inPass = yield* beginPass(kept);
            for (const runs of [few, many]) {
              yield* runCheckoutsSweeper({
                runs,
                sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
                kept: inPass,
              }).judge;
            }
            return yield* checkoutsListed();
          }).pipe(Effect.provideService(Clock.Clock, clock));
          expect((yield* sweep).length).toBe(60);
          const rechecked: Array<ReadonlyArray<string>> = [];
          for (const _ of Arr.range(1, 3)) {
            yield* clock.adjust(10 * 60_000 + 10_000);
            rechecked.push(yield* sweep);
          }
          expect(Arr.map(rechecked, (one) => one.length <= 30)).toEqual([true, true, true]);
          expect(new Set(rechecked.flat()).size).toBe(60);
        }),
      ),
    ));

  test.each([10, 11])(
    "%p keeps first kept in one pass are rechecked at most half in any later sweep",
    (count) =>
      runOnPath(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const runs = yield* keptRuns(idsLapsing(count, 18 * 60_000, 20 * 60_000), ["repo"]);
          const clock = yield* TestClock.make();
          const kept = keptVerdicts();
          const sweep = Effect.gen(function* () {
            yield* fs.remove(gitLog(), { force: true });
            yield* runCheckoutsSweeper({
              runs,
              sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
              kept: yield* beginPass(kept),
            }).judge;
            yield* clock.adjust(10 * 60_000 + 10_000);
            return yield* checkoutsListed();
          }).pipe(Effect.provideService(Clock.Clock, clock));
          expect((yield* sweep).length).toBe(count);
          const rechecked: Array<ReadonlyArray<string>> = [];
          for (const _ of Arr.range(1, 4)) {
            rechecked.push(yield* sweep);
          }
          expect(Arr.map(rechecked, (one) => one.length <= count / 2)).toEqual([
            true,
            true,
            true,
            true,
          ]);
          expect(new Set(rechecked.flat()).size).toBe(count);
        }),
      ),
  );

  test.each([
    [18 * 60_000, 20 * 60_000, 18 * 60_000, 20 * 60_000, 0, 0, 10_000, 0, 30],
    [610_000, 625_000, 610_000, 625_000, 0, 0, 10_000, 0, 30],
    [580_000, 595_000, 634_000, 637_000, 0, 19_000, 19_000, 0, 30],
    [900_000, 910_000, 1_200_000, 1_210_000, 5 * 60_000, 5 * 60_000, 10_000, 0, 30],
    [0, 9 * 60_000, 620_000, 19 * 60_000, 610_000, 610_000, 10_000, 0, 30],
    [18 * 60_000, 20 * 60_000, 18 * 60_000, 20 * 60_000, 0, 0, 10_000, 2, 31],
  ])(
    "sixty worktrees due from %pms to %pms and Run checkouts due from %pms to %pms, first kept in one pass whose Run sweeper reads the clock %pms after the worktree one, then %pms in later passes, each pass ending %pms after it, are rechecked at most half in any of the next three passes (a listing between the sweepers of later pass %p, %p of the keeps worktrees)",
    (
      worktreesFrom,
      worktreesTo,
      runsFrom,
      runsTo,
      firstGapMs,
      laterGapMs,
      tailMs,
      listingIn,
      worktreeCount,
    ) =>
      runOnPath(
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const branches = idsLapsing(worktreeCount, worktreesFrom, worktreesTo, (id) =>
              join(rig.root, "worktrees", id),
            );
            const worktrees = yield* Effect.forEach(branches, (branch) => collieWorktree(branch));
            const runs = yield* keptRuns(idsLapsing(60 - worktreeCount, runsFrom, runsTo), [
              "repo",
            ]);
            const elsewhere = join(rig.root, "elsewhere");
            yield* fakeGitAnswering({
              "rev-parse --path-format=absolute --git-dir": String.raw`$PWD/.git\n`,
              "rev-parse --path-format=absolute --git-common-dir": String.raw`$PWD/.git\n`,
              "worktree list --porcelain -z": `worktree $PWD\\0HEAD abc\\0\\0worktree ${elsewhere}\\0HEAD abc\\0\\0`,
              ...settledAnswers({ "status --porcelain": " M src/a.ts" }),
            });
            yield* mergedMr();
            const keeps = new Set([...worktrees, ...Arr.map(runs, (run) => `${run.dir}/repo`)]);
            const clock = yield* TestClock.make();
            const kept = keptVerdicts();
            const listed: Array<string> = [];
            const worktreesIn = (inPass: KeptVerdicts) =>
              worktreesSweeper({
                herdr: new Herdr(rig.pluginEnv()),
                stateDir: rig.stateDir,
                runs: recorded,
                registered,
                cwd: rig.projectDir,
                settling: Effect.sync(() => settling),
                kept: inPass,
              }).judge;
            const pass = (gapMs: number, listing = false) =>
              Effect.gen(function* () {
                yield* fs.remove(gitLog(), { force: true });
                const inPass = yield* beginPass(kept);
                const judged = [yield* worktreesIn(inPass)];
                const beforeListing = yield* askedIn();
                if (listing) {
                  yield* worktreesIn(yield* beginPass(kept));
                  listed.push(...Arr.map(yield* askedIn(), (call) => call.cwd));
                  yield* fs.remove(gitLog(), { force: true });
                }
                yield* clock.adjust(gapMs);
                judged.push(
                  yield* runCheckoutsSweeper({
                    runs,
                    sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
                    kept: inPass,
                  }).judge,
                );
                yield* clock.adjust(tailMs + 10 * 60_000);
                expect(
                  Arr.flatMap(judged, (one) => Arr.map(one.keep, (keep) => keep.target)).length,
                ).toBe(60);
                return Arr.dedupe(
                  Arr.filter(
                    Arr.map([...beforeListing, ...(yield* askedIn())], (call) => call.cwd),
                    (cwd) => keeps.has(cwd),
                  ),
                );
              }).pipe(Effect.provideService(Clock.Clock, clock));
            expect((yield* pass(firstGapMs)).length).toBe(60);
            const rechecked: Array<ReadonlyArray<string>> = [];
            for (const later of Arr.range(1, 3)) {
              rechecked.push(yield* pass(laterGapMs, later === listingIn));
            }
            expect(Arr.map(rechecked, (one) => one.length <= 30)).toEqual([true, true, true]);
            expect(
              new Set(Arr.filter([...rechecked.flat(), ...listed], (cwd) => keeps.has(cwd))).size,
            ).toBe(60);
          }),
        ),
      ),
  );

  test("keeps first kept in an earlier pass do not raise the half of a later pass's new keeps", () =>
    runOnPath(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const earlier = yield* keptRuns(idsLapsing(60, 12 * 60_000, 29 * 60_000), ["repo"]);
          const later = yield* keptRuns(idsLapsing(60, 100_000, 550_000), ["repo"]);
          const laterKeeps = new Set(Arr.map(later, (run) => `${run.dir}/repo`));
          const clock = yield* TestClock.make();
          const kept = keptVerdicts();
          const pass = (runs: ReadonlyArray<RunFacts>) =>
            Effect.gen(function* () {
              yield* fs.remove(gitLog(), { force: true });
              yield* runCheckoutsSweeper({
                runs,
                sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
                kept,
              }).judge;
              yield* clock.adjust(10 * 60_000 + 10_000);
              return Arr.filter(yield* checkoutsListed(), (cwd) => laterKeeps.has(cwd));
            }).pipe(Effect.provideService(Clock.Clock, clock));
          yield* pass(earlier);
          expect((yield* pass([...earlier, ...later])).length).toBe(60);
          const rechecked: Array<ReadonlyArray<string>> = [];
          for (const _ of Arr.range(1, 4)) {
            rechecked.push(yield* pass([...earlier, ...later]));
          }
          expect(Arr.map(rechecked, (one) => one.length <= 30)).toEqual([true, true, true, true]);
          expect(new Set(rechecked.flat()).size).toBe(60);
        }),
      ),
    ));

  test.each([false, true])(
    "worktrees whose own sweep has room keep their own times when the Run sweeper adds its keeps later in the pass (a listing between them: %p)",
    (listing) =>
      runOnPath(
        Effect.gen(function* () {
          const branches = idsLapsing(20, 12 * 60_000, 19 * 60_000, (id) =>
            join(rig.root, "worktrees", id),
          );
          const worktrees = yield* Effect.forEach(branches, (branch) => collieWorktree(branch));
          const runs = yield* keptRuns(
            [...idsLapsing(20, 60_000, 9 * 60_000), ...idsLapsing(20, 21 * 60_000, 29 * 60_000)],
            ["repo"],
          );
          const elsewhere = join(rig.root, "elsewhere");
          yield* fakeGitAnswering({
            "rev-parse --path-format=absolute --git-dir": String.raw`$PWD/.git\n`,
            "rev-parse --path-format=absolute --git-common-dir": String.raw`$PWD/.git\n`,
            "worktree list --porcelain -z": `worktree $PWD\\0HEAD abc\\0\\0worktree ${elsewhere}\\0HEAD abc\\0\\0`,
            ...settledAnswers({ "status --porcelain": " M src/a.ts" }),
          });
          yield* mergedMr();
          const kept = keptVerdicts();
          const worktreesIn = (inPass: KeptVerdicts) =>
            worktreesSweeper({
              herdr: new Herdr(rig.pluginEnv()),
              stateDir: rig.stateDir,
              runs: recorded,
              registered,
              cwd: rig.projectDir,
              settling: Effect.sync(() => settling),
              kept: inPass,
            }).judge;
          const runsIn = (inPass: KeptVerdicts) =>
            runCheckoutsSweeper({
              runs,
              sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
              kept: inPass,
            }).judge;
          yield* Effect.gen(function* () {
            const inPass = yield* beginPass(kept);
            yield* worktreesIn(inPass);
            if (listing) {
              const listed = yield* beginPass(kept);
              yield* worktreesIn(listed);
              yield* runsIn(listed);
            }
            yield* runsIn(inPass);
          }).pipe(Effect.provideService(Clock.Clock, yield* TestClock.make()));
          expect(
            Arr.filter(worktrees, (path) => {
              const until = kept.checkouts.get(path)?.until ?? Number.NaN;
              return until >= 12 * 60_000 && until < 19 * 60_000;
            }),
          ).toEqual(worktrees);
        }),
      ),
  );

  test("a keep's first recheck stays at its own time when unrelated keeps crowding the sweep before it are remembered beside it", () =>
    runOnPath(
      Effect.gen(function* () {
        const [own] = yield* keptRuns(idsLapsing(1, 23 * 60_000, 25 * 60_000), ["repo"]);
        const unrelated = yield* keptRuns(idsLapsing(40, 14 * 60_000, 19 * 60_000), ["repo"]);
        const ownLapse = (some: ReadonlyArray<RunFacts>) =>
          Effect.gen(function* () {
            const kept = keptVerdicts();
            yield* runCheckoutsSweeper({
              runs: some,
              sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
              kept,
            }).judge.pipe(Effect.provideService(Clock.Clock, yield* TestClock.make()));
            return kept.checkouts.get(`${own!.dir}/repo`)?.until;
          });
        const alone = yield* ownLapse([own!]);
        expect(alone).toBeGreaterThan(23 * 60_000);
        expect(yield* ownLapse([own!, ...unrelated])).toBe(alone);
      }),
    ));

  test("in a crowded pass the half of keeps whose own times come first keep them", () =>
    runOnPath(
      Effect.gen(function* () {
        const runs = yield* keptRuns(idsLapsing(60, 0, 9 * 60_000), ["repo"]);
        const rememberIn = (some: ReadonlyArray<RunFacts>) =>
          Effect.gen(function* () {
            const kept = keptVerdicts();
            yield* runCheckoutsSweeper({
              runs: some,
              sessions: [{ herdr: new Herdr(rig.pluginEnv()) }],
              kept,
            }).judge.pipe(Effect.provideService(Clock.Clock, yield* TestClock.make()));
            return Arr.map(some, (run) => ({
              dir: run.dir,
              until: kept.checkouts.get(`${run.dir}/repo`)?.until ?? Number.NaN,
            }));
          });
        const alone = Arr.flatten(yield* Effect.forEach(runs, (run) => rememberIn([run])));
        const together = new Map(
          Arr.map(yield* rememberIn(runs), (one) => [one.dir, one.until] as const),
        );
        const first = Arr.take(
          Arr.sort(
            alone,
            Order.mapInput(Order.Number, (one: { until: number }) => one.until),
          ),
          30,
        );
        expect(Arr.map(first, (one) => together.get(one.dir))).toEqual(
          Arr.map(first, (one) => one.until),
        );
      }),
    ));
};
