import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { runOnPath } from "./support/forge";
import { runEffect } from "./support/effect";
import { mrSet } from "../src/board-model";
import {
  classifyGivenSet,
  classifyGivenTarget,
  reviewedTargets,
  targetKind,
  classifyTarget,
  classifyWorkSource,
  confirmLine,
  inferInput,
  inferInputs,
  inputValues,
  resolveCandidates,
  targetCandidates,
  workSourceCandidates,
} from "../src/inputs";
import type { RunFacts, RunState } from "../src/runs";
import { runFacts } from "./support/records";
import { Rig } from "./support/recorder";
import { FakeBin } from "./support/bin";

let rig: Rig;
let bin: FakeBin;
let planned: Array<RunFacts>;

const join = (...parts: Array<string>) => pipe(Arr.join(parts, "/"), Str.replaceAll(/\/+/g, "/"));
const mkdir = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeDirectory(path, { recursive: true }));
const writeFile = (path: string, text: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(path, text));

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      bin = yield* FakeBin.make(join(rig.root, "bin"));
      planned = [];
    }),
  ),
);

afterEach(() =>
  runEffect(
    Effect.gen(function* () {
      yield* bin.restore();
      yield* rig.close();
    }),
  ),
);

const ctx = () => ({ cwd: rig.projectDir });

const glabListing = (lists: {
  branch?: ReadonlyArray<number>;
  assignee?: string;
  author?: string;
}) =>
  `case "$1 $2 $3" in
      "config get token") echo glpat-test ;;
      "api --hostname "*) case "$*" in
          *"merge_requests?source_branch="*) echo '${branchMrs(lists.branch ?? [])}' ;;
          *"assignee_username="*) echo '${lists.assignee ?? "[]"}' ;;
          *"author_username="*) echo '${lists.author ?? "[]"}' ;;
          *"-X GET user") echo '{"id":1,"username":"me"}' ;;
          *) exit 1 ;;
        esac ;;
      *) exit 0 ;;
    esac`;

const branchMrs = (iids: ReadonlyArray<number>) =>
  `[${Arr.join(
    Arr.map(
      iids,
      (iid) => `{"iid": ${iid}, "state": "opened", "created_at": "2026-10-20T12:00:00Z"}`,
    ),
    ",",
  )}]`;

test("diff-target prefers the open merge request", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", glabListing({ branch: [42] }));
      yield* bin.add("git", gitOn("add-picker"));

      expect(yield* inferInput("target", "diff-target", ctx())).toMatchObject({
        value: "mr:gitlab.example.com/g/p!42",
        source: "branch add-picker's open merge request !42",
        needsAsking: false,
      });
    }),
  ));

test("diff-target falls back to the branch diff when there is no open merge request", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", `exit 1`);
      yield* bin.add(
        "git",
        `case "$1 $2" in
      "rev-parse --git-dir") echo .git ;;
      "rev-parse --abbrev-ref") echo feature/add-picker ;;
      "symbolic-ref --short") echo origin/main ;;
      *) exit 1 ;;
    esac`,
      );

      expect(yield* inferInput("target", "diff-target", ctx())).toMatchObject({
        value: "branch:main...feature/add-picker",
        source: "feature/add-picker vs main",
      });
    }),
  ));

test("diff-target skips a merge request that is no longer open", () =>
  runOnPath(
    Effect.gen(function* () {
      // WARNING: glab lists only open merge requests, so a merged one is not there.
      yield* bin.add("glab", glabListing({}));
      yield* bin.add(
        "git",
        `case "$1 $2" in
      "rev-parse --git-dir") echo .git ;;
      "rev-parse --abbrev-ref") echo feature/x ;;
      "symbolic-ref --short") echo origin/master ;;
      *) exit 1 ;;
    esac`,
      );

      expect(yield* inferInput("target", "diff-target", ctx())).toMatchObject({
        value: "branch:master...feature/x",
      });
    }),
  ));

test("diff-target ends at the working tree on the default branch", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", `exit 1`);
      yield* bin.add(
        "git",
        `case "$1 $2" in
      "rev-parse --git-dir") echo .git ;;
      "rev-parse --abbrev-ref") echo main ;;
      "symbolic-ref --short") echo origin/main ;;
      *) exit 1 ;;
    esac`,
      );

      expect(yield* inferInput("target", "diff-target", ctx())).toMatchObject({
        value: "worktree",
        source: "working tree",
        needsAsking: false,
      });
    }),
  ));

test("diff-target finds the base by name when origin/HEAD is missing", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", `exit 1`);
      yield* bin.add(
        "git",
        `case "$*" in
      "rev-parse --git-dir") echo .git ;;
      "rev-parse --abbrev-ref HEAD") echo topic ;;
      "symbolic-ref --short refs/remotes/origin/HEAD") exit 1 ;;
      "rev-parse --verify --quiet main") exit 1 ;;
      "rev-parse --verify --quiet master") echo abc123 ;;
      *) exit 1 ;;
    esac`,
      );

      expect(yield* inferInput("target", "diff-target", ctx())).toMatchObject({
        value: "branch:master...topic",
      });
    }),
  ));

test("no glab and no git leaves nothing to infer, so the human types it", () =>
  runOnPath(
    Effect.gen(function* () {
      expect(yield* inferInput("target", "diff-target", { cwd: rig.projectDir })).toMatchObject({
        value: "",
        source: "ask",
        needsAsking: true,
        candidates: [],
      });
    }),
  ));

test("goal is always asked and a flag always defaults to false", () =>
  runOnPath(
    Effect.gen(function* () {
      expect(yield* inferInput("goal", "goal", ctx())).toMatchObject({
        needsAsking: true,
        question: "What is the goal?",
      });
      expect(yield* inferInput("post", "flag", ctx())).toMatchObject({
        value: "false",
        source: "default",
        needsAsking: false,
      });
    }),
  ));

test("the confirm line shows every input with where it came from", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", `exit 1`);
      yield* bin.add("git", `echo main`);

      const resolutions = yield* inferInputs({ target: "diff-target", post: "flag" }, ctx());

      expect(confirmLine("review", resolutions)).toBe(
        "review: target=worktree [working tree]  post=false [default]",
      );
      expect(
        confirmLine("implement", resolutions, { name: "wide-scope", source: "from target" }),
      ).toContain("branch=wide-scope [from target]");
    }),
  ));

test("plan-dir takes the newest finished run with a SPEC in this repo, else asks", () =>
  runOnPath(
    Effect.gen(function* () {
      const ctxWithState = withState;

      expect(yield* inferInput("plan", "plan-dir", ctxWithState())).toMatchObject({
        needsAsking: true,
        value: "",
      });

      const make = (slug: string, cwd: string, status: RunState, spec: boolean, created: string) =>
        makePlanRun(slug, cwd, created, status, spec);

      yield* make("other-repo", "/somewhere/else", "succeeded", true, "2026-08-27T12:00:00.000Z");
      yield* make("unfinished", rig.projectDir, "failed", true, "2026-08-27T11:00:00.000Z");
      yield* make("no-spec", rig.projectDir, "succeeded", false, "2026-08-27T10:00:00.000Z");
      yield* make("older-goal", rig.projectDir, "succeeded", true, "2026-08-27T08:00:00.000Z");
      const newest = yield* make(
        "newest-goal",
        rig.projectDir,
        "succeeded",
        true,
        "2026-08-27T09:00:00.000Z",
      );

      expect(yield* inferInput("plan", "plan-dir", ctxWithState())).toMatchObject({
        value: join(newest.dir, "plan"),
        source: `plan run ${newest.id}`,
        label: "newest-goal",
        needsAsking: false,
      });
    }),
  ));

test("a work-source with exactly one candidate is inferred, kind and all", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", `echo add-picker`);
      const plan = yield* makePlanRun("newest-goal", rig.projectDir, "2026-08-27T09:00:00.000Z");

      const resolved = yield* inferInput("plan", "work-source", withState());

      expect(resolved).toMatchObject({
        value: join(plan.dir, "plan"),
        kind: "plan-dir",
        source: `plan run ${plan.id}`,
        label: "newest-goal",
        needsAsking: false,
      });
      expect(resolved.candidates).toBeUndefined();
      expect(confirmLine("implement", [resolved])).toContain(`[plan-dir · plan run ${plan.id}]`);
    }),
  ));

test("a Linear id in the branch is the one candidate when nothing has been planned", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", `echo feature/ENG-42-add-picker`);

      expect(yield* inferInput("plan", "work-source", withState())).toMatchObject({
        value: "ENG-42",
        kind: "linear",
        source: "branch feature/ENG-42-add-picker",
        needsAsking: false,
      });
    }),
  ));

test("a work-source with no candidate has to be asked for", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", `echo add-picker`);

      const resolved = yield* inferInput("plan", "work-source", withState());

      expect(resolved).toMatchObject({ value: "", needsAsking: true });
      expect(resolved.candidates).toEqual([]);
    }),
  ));

test("a work-source with several candidates offers all of them, newest plans first", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", `echo feature/ENG-42-add-picker`);
      yield* makePlanRun("oldest", rig.projectDir, "2026-08-27T06:00:00.000Z");
      yield* makePlanRun("fourth", rig.projectDir, "2026-08-27T07:00:00.000Z");
      yield* makePlanRun("third", rig.projectDir, "2026-08-27T08:00:00.000Z");
      yield* makePlanRun("second", rig.projectDir, "2026-08-27T09:00:00.000Z");
      yield* makePlanRun("first", rig.projectDir, "2026-08-27T10:00:00.000Z");

      const resolved = yield* inferInput("plan", "work-source", withState());

      expect(resolved.needsAsking).toBe(true);
      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(resolved.candidates), (present) =>
            Arr.map(present, (c) => [c.kind, c.label ?? c.value]),
          ),
        ),
      ).toEqual([
        ["plan-dir", "first"],
        ["plan-dir", "second"],
        ["plan-dir", "third"],
        ["linear", "ENG-42"],
      ]);
    }),
  ));

test("candidates come back empty rather than throwing without a state dir", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", `exit 1`);

      expect(yield* workSourceCandidates({ cwd: rig.projectDir })).toEqual([]);
    }),
  ));

test("what the human types is classified as a plan dir, a Linear issue or free text", () =>
  runOnPath(
    Effect.gen(function* () {
      const spec = join(rig.projectDir, "plan");
      yield* mkdir(spec);
      yield* writeFile(join(spec, "SPEC.md"), "# spec\n");

      expect(yield* classifyWorkSource("ENG-42")).toMatchObject({
        kind: "linear",
        value: "ENG-42",
      });
      expect(yield* classifyWorkSource(" eng-42 ")).toMatchObject({
        kind: "linear",
        value: "ENG-42",
      });
      expect(
        yield* classifyWorkSource("https://linear.app/cego/issue/FRO-149/prmpt-modal-skal-rettes"),
      ).toMatchObject({ kind: "linear", value: "FRO-149" });
      expect(yield* classifyWorkSource(spec)).toMatchObject({ kind: "plan-dir", value: spec });
      expect(yield* classifyWorkSource("make the picker remember the last workflow")).toMatchObject(
        {
          kind: "text",
          value: "make the picker remember the last workflow",
          label: "make-the-picker-remember",
        },
      );
      expect(yield* classifyWorkSource(join(rig.projectDir, "nope"))).toMatchObject({
        kind: "text",
      });
    }),
  ));

test("a Linear issue URL that is the whole input is the issue, whatever its scheme's case or what follows the id", () =>
  runOnPath(
    Effect.gen(function* () {
      expect(
        yield* classifyWorkSource(
          " https://linear.app/example/issue/eng-123/example-title?utm_source=x#comment \n",
        ),
      ).toMatchObject({ kind: "linear", value: "ENG-123" });
      expect(
        yield* classifyWorkSource("HTTPS://Linear.app/example/issue/ENG-123/example-title"),
      ).toMatchObject({ kind: "linear", value: "ENG-123" });
    }),
  ));

test("a Linear URL that is not an issue's whole input stays the text it was typed as", () =>
  runOnPath(
    Effect.gen(function* () {
      expect(yield* classifyWorkSource("https://linear.app/search?q=/issue/ENG-123")).toMatchObject(
        { kind: "text", value: "https://linear.app/search?q=/issue/ENG-123" },
      );
      const brief =
        "Fix the title. Tracking issue https://linear.app/example/issue/ENG-123/example-title\nAlso preserve keyboard navigation.";
      expect(yield* classifyWorkSource(`\n${brief}\n`)).toMatchObject({
        kind: "text",
        value: brief,
      });
    }),
  ));

test("the menu resolves a work-source to a candidate", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", `echo feature/ENG-42-add-picker`);
      const plan = yield* makePlanRun("newest-goal", rig.projectDir, "2026-08-27T09:00:00.000Z");
      const resolved = yield* inferInput("plan", "work-source", withState());

      const asked: Array<string> = [];
      const ok = yield* resolveCandidates(resolved, {
        menu: (items, opts) => {
          asked.push(opts.header);
          return Effect.succeed(items[0]!);
        },
        ask: () => Effect.succeed(null),
      });

      expect(ok).toBe(true);
      expect(asked[0]).toContain("What should be built?");
      expect(resolved).toMatchObject({
        value: join(plan.dir, "plan"),
        kind: "plan-dir",
        source: `plan run ${plan.id}`,
        needsAsking: false,
      });
    }),
  ));

test("the menu always offers Type it…, and classifies what comes back", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", `echo add-picker`);
      const resolved = yield* inferInput("plan", "work-source", withState());

      const titles: Array<string> = [];
      const ok = yield* resolveCandidates(resolved, {
        menu: (items) => {
          titles.push(...Arr.map(items, (i) => i.title));
          return Effect.succeed(
            Option.getOrUndefined(Arr.findFirst(items, (i) => i.id === "type"))!,
          );
        },
        ask: () => Effect.succeed("https://linear.app/cego/issue/FRO-149/prmpt-modal"),
      });

      expect(ok).toBe(true);
      expect(titles).toEqual(["Type it…"]);
      expect(resolved).toMatchObject({ value: "FRO-149", kind: "linear", source: "typed" });
    }),
  ));

test("free text typed into the menu is kept as the work source", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", `echo add-picker`);
      const resolved = yield* inferInput("plan", "work-source", withState());

      yield* resolveCandidates(resolved, {
        menu: (items) =>
          Effect.succeed(Option.getOrUndefined(Arr.findFirst(items, (i) => i.id === "type"))!),
        ask: () => Effect.succeed("teach the picker to remember the last workflow"),
      });

      expect(resolved).toMatchObject({
        value: "teach the picker to remember the last workflow",
        kind: "text",
        source: "typed",
      });
    }),
  ));

test("escaping the menu or the question leaves the work-source unresolved", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", `echo add-picker`);

      const escaped = yield* inferInput("plan", "work-source", withState());
      expect(
        yield* resolveCandidates(escaped, {
          menu: () => Effect.succeed(null),
          ask: () => Effect.succeed("x"),
        }),
      ).toBe(false);
      expect(escaped.value).toBe("");

      const blank = yield* inferInput("plan", "work-source", withState());
      expect(
        yield* resolveCandidates(blank, {
          menu: (items) =>
            Effect.succeed(Option.getOrUndefined(Arr.findFirst(items, (i) => i.id === "type"))!),
          ask: () => Effect.succeed("   "),
        }),
      ).toBe(false);
      expect(blank.value).toBe("");
    }),
  ));

test("prompts see the resolved kind alongside the value", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", `echo feature/ENG-42-add-picker`);

      const resolutions = yield* inferInputs({ plan: "work-source", post: "flag" }, withState());

      expect(inputValues(resolutions)).toEqual({
        plan: "ENG-42",
        plan_kind: "linear",
        post: "false",
      });
    }),
  ));

function withState() {
  return { cwd: rig.projectDir, runs: planned };
}

function makePlanRun(
  slug: string,
  cwd: string,
  created: string,
  state: RunState = "succeeded",
  spec = true,
  extra: Partial<RunFacts> = {},
) {
  return Effect.gen(function* () {
    const dir = join(rig.stateDir, "runs", slug);
    const run = runFacts({
      id: slug,
      workflow: "plan",
      project: cwd,
      cwd,
      created,
      finished: state === "succeeded" ? created : null,
      state,
      dir,
      ...extra,
    });
    yield* mkdir(dir);
    if (spec) {
      yield* mkdir(join(dir, "plan"));
      yield* writeFile(join(dir, "plan", "SPEC.md"), "# spec\n");
    }
    planned = [...planned, run].sort((a, b) => pipe(b.created, Str.localeCompare(a.created)));
    return run;
  });
}

function gitOn(branch: string, base = "origin/main", porcelain = " M src/x.ts") {
  return `case "$1 $2" in
      "rev-parse --git-dir") echo .git ;;
      "remote get-url") [ "$3" = origin ] && echo git@gitlab.example.com:g/p.git || exit 1 ;;
      "rev-parse --abbrev-ref") echo ${branch} ;;
      "symbolic-ref --short") echo ${base} ;;
      "status --porcelain") echo "${porcelain}" ;;
      *) exit 1 ;;
    esac`;
}

test("diff-target offers the MR, the branch and the working tree, inference first", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", glabListing({ branch: [42] }));
      yield* bin.add("git", gitOn("add-picker"));

      const resolved = yield* inferInput("target", "diff-target", ctx());

      expect(resolved.value).toBe("mr:gitlab.example.com/g/p!42");
      expect(resolved.kind).toBe("mr");
      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(resolved.candidates), (present_) =>
            Arr.map(present_, (c) => [c.kind, c.value]),
          ),
        ),
      ).toEqual([
        ["mr", "mr:gitlab.example.com/g/p!42"],
        ["branch", "branch:main...add-picker"],
        ["worktree", "worktree"],
      ]);
    }),
  ));

test("with no MR for this branch, my own open MRs are offered instead", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add(
        "glab",
        glabListing({
          assignee: '[{"iid": 7, "title": "mine to review"}]',
          author: '[{"iid": 7, "title": "mine to review"}, {"iid": 9, "title": "also mine"}]',
        }),
      );
      yield* bin.add("git", gitOn("add-picker"));

      const resolved = yield* inferInput("target", "diff-target", ctx());

      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(resolved.candidates), (present__) =>
            Arr.map(present__, (c) => [c.kind, c.value]),
          ),
        ),
      ).toEqual([
        ["mr", "mr:gitlab.example.com/g/p!7"],
        ["mr", "mr:gitlab.example.com/g/p!9"],
        ["branch", "branch:main...add-picker"],
        ["worktree", "worktree"],
      ]);
      expect(resolved.value).toBe("branch:main...add-picker");
    }),
  ));

test("my own open MRs are never what inference lands on by itself", () =>
  runOnPath(
    Effect.gen(function* () {
      const old = '[{"iid": 41, "title": "something old"}, {"iid": 314, "title": "this work"}]';
      yield* bin.add("glab", glabListing({ assignee: old, author: old }));
      yield* bin.add("git", gitOn("main", "origin/main", ""));

      const resolved = yield* inferInput("target", "diff-target", ctx());

      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(resolved.candidates), (present___) =>
            Arr.map(present___, (c) => c.value),
          ),
        ),
      ).toEqual(["mr:gitlab.example.com/g/p!41", "mr:gitlab.example.com/g/p!314", "worktree"]);
      expect(resolved.value).toBe("worktree");
      expect(resolved.needsAsking).toBeFalsy();
    }),
  ));

test("a clean tree on the default branch still offers the working tree", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", `exit 1`);
      yield* bin.add("git", gitOn("main", "origin/main", ""));

      const resolved = yield* inferInput("target", "diff-target", ctx());

      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(resolved.candidates), (present____) =>
            Arr.map(present____, (c) => c.kind),
          ),
        ),
      ).toEqual(["worktree"]);
      expect(resolved.value).toBe("worktree");
    }),
  ));

test("what the human types is classified as an MR, a range or a branch", () => {
  expect(classifyTarget("42", "main", "gitlab.example.com/g/p")).toMatchObject({
    kind: "mr",
    value: "mr:gitlab.example.com/g/p!42",
    label: "!42",
  });
  expect(classifyTarget("!42", "main")).toMatchObject({ kind: "mr", value: "mr:42", label: "!42" });
  expect(
    classifyTarget(
      "https://gitlab.cego.dk/cego/herdr-plugin/-/merge_requests/128",
      "main",
      "other/g/p",
    ),
  ).toMatchObject({ kind: "mr", value: "mr:gitlab.cego.dk/cego/herdr-plugin!128", label: "!128" });
  expect(
    classifyTarget("https://gitlab.cego.dk/cego/sub/deep/-/merge_requests/9", "main"),
  ).toMatchObject({ value: "mr:gitlab.cego.dk/cego/sub/deep!9", label: "!9" });
  expect(classifyTarget("main...add-picker", "main")).toMatchObject({
    kind: "branch",
    value: "branch:main...add-picker",
  });
  expect(classifyTarget("worktree", "main")).toMatchObject({ kind: "worktree", value: "worktree" });
  expect(classifyTarget("add-picker", "main")).toMatchObject({
    kind: "branch",
    value: "branch:main...add-picker",
  });
  expect(classifyTarget("   ", "main")).toBeNull();
});

test("a pull request URL or GitHub target is a merge request, never a branch", () => {
  expect(classifyTarget("https://github.com/cego/collie/pull/30/files", "main")).toMatchObject({
    kind: "mr",
    value: "mr:github.com/cego/collie#30",
  });
  expect(classifyTarget("#30", "main", "github.com/cego/collie")).toMatchObject({
    kind: "mr",
    value: "mr:github.com/cego/collie#30",
  });
  expect(targetKind("mr:github.com/cego/collie#30")).toBe("mr");
  expect(classifyTarget("cego/collie#30", "main", "gitlab.cego.dk/g/p")).toMatchObject({
    kind: "mr",
    value: "mr:github.com/cego/collie#30",
    label: "#30",
  });
});

test.each([
  ["a GitHub checkout", "github.com/cego/collie", "mr:github.com/cego/collie#30", "#30"],
  ["a GitLab checkout", "gitlab.cego.dk/cego/app", "mr:gitlab.cego.dk/cego/app!30", "!30"],
])("#30, !30 and 30 typed in %s are its forge's own merge request", (_, project, value, label) => {
  for (const typed of ["#30", "!30", "30"]) {
    expect(classifyTarget(typed, "main", project)).toMatchObject({ kind: "mr", value, label });
  }
});

test("a diff-target given on the command line is normalised, not just shaped", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", gitOn("add-picker"));

      const url = yield* classifyGivenTarget(
        "https://gitlab.cego.dk/cego/collie/-/merge_requests/2",
        ctx(),
      );
      expect(url).toMatchObject({ kind: "mr", value: "mr:gitlab.cego.dk/cego/collie!2" });

      expect(yield* classifyGivenTarget("worktree", ctx())).toMatchObject({ kind: "worktree" });
      expect(yield* classifyGivenTarget("branch:main...x", ctx())).toMatchObject({
        kind: "branch",
        value: "branch:main...x",
      });
      expect(yield* classifyGivenTarget("mr:12", ctx())).toMatchObject({
        kind: "mr",
        value: "mr:12",
      });
      expect(yield* classifyGivenTarget("add-picker", ctx())).toMatchObject({
        kind: "branch",
        value: "branch:main...add-picker",
      });
      // WARNING: a shape nothing recognises is refused by whoever admits it, never read as worktree.
      expect(targetKind("https://gitlab.cego.dk/cego/collie/-/merge_requests/2")).toBe("");
      expect(targetKind("mr:group/app")).toBe("");
    }),
  ));

test("a diff-target naming several merge requests is each normalised, or refused naming the one that is none", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("git", gitOn("add-picker"));
      expect(
        yield* classifyGivenSet(
          "https://gitlab.cego.dk/cego/collie/-/merge_requests/2, !7 cego/collie#9",
          ctx(),
        ),
      ).toEqual({
        value:
          "mr:gitlab.cego.dk/cego/collie!2 mr:gitlab.example.com/g/p!7 mr:github.com/cego/collie#9",
      });
      expect(yield* classifyGivenSet("!7 add-picker", ctx())).toEqual({ unresolved: "add-picker" });
      expect(yield* classifyGivenSet("!7", ctx())).toBeNull();
      expect(yield* classifyGivenSet("main...add-picker other", ctx())).toBeNull();
    }),
  ));

test("the target menu always shows, and Type it… classifies what comes back", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", `exit 1`);
      yield* bin.add("git", gitOn("add-picker"));
      const resolved = yield* inferInput("target", "diff-target", ctx());

      const titles: Array<string> = [];
      const ok = yield* resolveCandidates(resolved, {
        menu: (items, opts) => {
          titles.push(...Arr.map(items, (i) => i.title));
          expect(opts.header).toContain("Review what?");
          return Effect.succeed(
            Option.getOrUndefined(Arr.findFirst(items, (i) => i.id === "type"))!,
          );
        },
        ask: () => Effect.succeed("!128"),
      });

      expect(ok).toBe(true);
      expect(titles).toEqual(["add-picker", "working tree", "Type it…"]);
      expect(resolved).toMatchObject({
        value: "mr:gitlab.example.com/g/p!128",
        kind: "mr",
        source: "typed",
      });
    }),
  ));

test("picking the top of the target menu reproduces plain inference", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", `exit 1`);
      yield* bin.add("git", gitOn("add-picker"));
      const resolved = yield* inferInput("target", "diff-target", ctx());
      const inferredValue = resolved.value;

      const ok = yield* resolveCandidates(resolved, {
        menu: (items) => Effect.succeed(items[0]!),
        ask: () => Effect.succeed(null),
      });

      expect(ok).toBe(true);
      expect(resolved.value).toBe(inferredValue);
      expect(resolved.value).toBe("branch:main...add-picker");
    }),
  ));

test("escaping the target menu leaves the run unstarted", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", `exit 1`);
      yield* bin.add("git", gitOn("add-picker"));
      const resolved = yield* inferInput("target", "diff-target", ctx());

      expect(
        yield* resolveCandidates(resolved, {
          menu: () => Effect.succeed(null),
          ask: () => Effect.succeed("x"),
        }),
      ).toBe(false);
    }),
  ));

test("targetCandidates offers nothing outside a checkout, and does not throw", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", `exit 1`);
      yield* bin.add("git", `exit 1`);

      expect(yield* targetCandidates(ctx())).toEqual([]);
    }),
  ));

test("an MR candidate carries the project its checkout pushes to", () =>
  runOnPath(
    Effect.gen(function* () {
      yield* bin.add("glab", glabListing({ branch: [42] }));
      yield* bin.add(
        "git",
        `case "$*" in
      "rev-parse --git-dir") echo .git ;;
      "rev-parse --abbrev-ref HEAD") echo add-picker ;;
      "remote get-url origin") echo git@gitlab.cego.dk:cego/herdr-plugin.git ;;
      *) exit 1 ;;
    esac`,
      );

      const [mr] = yield* targetCandidates(ctx());
      expect(mr).toMatchObject({
        kind: "mr",
        value: "mr:gitlab.cego.dk/cego/herdr-plugin!42",
        label: "!42",
      });
      expect(mr!.label).toBe("!42");
    }),
  ));

test("the targets this repo has already reviewed are offered without pasting them", () =>
  runOnPath(
    Effect.gen(function* () {
      const reviewed = (slug: string, target: string, created: string, cwd = rig.projectDir) =>
        makePlanRun(slug, cwd, created, "succeeded", false, {
          workflow: "review",
          settled: {
            inputs: { target, target_kind: targetKind(target) },
            strategies: { target: "diff-target" },
          },
        });
      yield* reviewed("old", "mr:gitlab/x!7", "2026-08-01T10:00:00Z");
      yield* reviewed("new", "branch:main...feature", "2026-08-30T10:00:00Z");
      yield* reviewed("again", "mr:gitlab/x!7", "2026-08-31T10:00:00Z");
      yield* reviewed("elsewhere", "mr:other!1", "2026-08-31T11:00:00Z", "/somewhere/else");

      const remembered = yield* reviewedTargets(planned, rig.projectDir, 5);

      expect(Arr.map(remembered, (c) => [c.value, c.kind])).toEqual([
        ["mr:gitlab/x!7", "mr"],
        ["branch:main...feature", "branch"],
      ]);
      expect(remembered[0]!.source).toContain("reviewed");

      yield* bin.add("glab", `exit 1`);
      yield* bin.add("git", gitOn("add-picker"));
      const candidates = yield* targetCandidates({ cwd: rig.projectDir, runs: planned });
      const values = Arr.map(candidates, (c) => c.value);
      expect(values.indexOf("mr:gitlab/x!7")).toBeGreaterThan(values.indexOf("worktree"));
      expect(Arr.filter(values, (v) => v === "branch:main...feature")).toHaveLength(1);
    }),
  ));

test("host-qualified GitLab and GitHub refs classify as MRs and resolve in mrSet, and bare mr: targets normalize on GitHub", () =>
  runOnPath(
    Effect.gen(function* () {
      expect(classifyTarget("gitlab.cego.dk/group/repo!12", "main")).toMatchObject({
        kind: "mr",
        value: "mr:gitlab.cego.dk/group/repo!12",
        label: "!12",
      });
      expect(classifyTarget("gitlab.cego.dk/a/b/c!12", "main")).toMatchObject({
        kind: "mr",
        value: "mr:gitlab.cego.dk/a/b/c!12",
        label: "!12",
      });
      expect(classifyTarget("github.com/cego/collie#12", "main")).toMatchObject({
        kind: "mr",
        value: "mr:github.com/cego/collie#12",
        label: "#12",
      });
      expect(mrSet("gitlab.cego.dk/group/a!12, gitlab.cego.dk/a/b/c!34")).toEqual({
        mrs: [
          {
            id: "gitlab.cego.dk/group/a!12",
            target: "mr:gitlab.cego.dk/group/a!12",
            url: "https://gitlab.cego.dk/group/a/-/merge_requests/12",
          },
          {
            id: "gitlab.cego.dk/a/b/c!34",
            target: "mr:gitlab.cego.dk/a/b/c!34",
            url: "https://gitlab.cego.dk/a/b/c/-/merge_requests/34",
          },
        ],
      });

      const githubCtx = {
        cwd: rig.projectDir,
        run: (cmd: string, args: ReadonlyArray<string>) =>
          Effect.succeed(
            cmd === "git" && args[0] === "remote" && args[1] === "get-url"
              ? { code: 0, stdout: "git@github.com:cego/collie.git\n" }
              : { code: 1, stdout: "" },
          ),
      };
      expect(yield* classifyGivenTarget("mr:12", githubCtx)).toEqual({
        kind: "mr",
        value: "mr:github.com/cego/collie#12",
        source: "typed",
      });
      expect(yield* classifyGivenTarget("mr:#12", githubCtx)).toEqual({
        kind: "mr",
        value: "mr:github.com/cego/collie#12",
        source: "typed",
      });
    }),
  ));
