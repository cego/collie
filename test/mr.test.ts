import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe } from "effect/Function";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import { runEffect } from "./support/effect";
import { FORGES, forgeOfHost } from "../src/forge/forge";
import { forgeHttpTest } from "../src/forge/http";
import { fakeForge, forgeHttpOver, CLI, FORGE_HOST, PROJECT } from "./support/forge";
import type { ForgeModel } from "./support/forge";
import {
  autoMergingHere,
  forgeHere,
  prepareMergeRequest,
  linearIssues,
  mrTarget,
  mrIdIn,
  postNote,
  projectFromRemote,
  resolveAssignee,
  shell,
  whatItSaid,
} from "../src/mr";
import { parseMrUrl, parseMrTarget } from "../src/board-model";
import type { MrForge } from "../src/board-model";
import { gitlab, gitlabForProject, hostOf, mrDetails, repoArgs } from "../src/forge/gitlab";
import { Rig } from "./support/recorder";
import { epochMs } from "../src/time";
import { stringifyJson } from "../src/json";

let rig: Rig;

beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
    }),
  ),
);

afterEach(() => runEffect(rig.close()));

function runner(table: Record<string, { code?: number; stdout?: string }>) {
  return (cmd: string, args: Array<string>) =>
    Effect.succeed(
      (() => {
        const key = `${cmd} ${Arr.join(args, " ")}`;
        const hit = table[key] ?? table[`${cmd} ${args[0]}`];
        return { code: hit?.code ?? (hit ? 0 : 1), stdout: hit?.stdout ?? "" };
      })(),
    );
}

test("a host's forge is GitHub on github.com, GitLab on the Flock's GitLab or a gitlab host, else none", () => {
  expect(forgeOfHost("github.com")).toBe("github");
  expect(forgeOfHost("gitlab.cego.dk")).toBe("gitlab");
  expect(forgeOfHost("gitlab.example.com")).toBe("gitlab");
  expect(forgeOfHost("code.example.com", "code.example.com")).toBe("gitlab");
  expect(forgeOfHost("code.example.com")).toBeNull();
  expect(forgeOfHost("bitbucket.org", "gitlab.cego.dk")).toBeNull();
});

test("settled commit and Run references do not inspect a checkout to find a merge request", () =>
  runEffect(
    Effect.gen(function* () {
      const calls: Array<string> = [];
      const run = (command: string, args: Array<string>) => {
        calls.push(`${command} ${Arr.join(args, " ")}`);
        return Effect.succeed({ code: 1, stdout: "" });
      };
      for (const ref of [
        "6cca5bdad3f87d9aec3ebeef1086c6b419952015",
        "run-9284fbdb",
        "vm-mk/run-9284fbdb",
        "",
        "branch:main",
      ]) {
        expect(yield* mrIdIn(ref, "/removed-checkout", run)).toBeNull();
      }
      expect(calls).toEqual([]);
    }),
  ));

test("legacy merge request references still resolve against their checkout", () =>
  runEffect(
    Effect.gen(function* () {
      const run = runner({
        "git remote get-url origin": { stdout: "git@gitlab.example.com:group/app.git\n" },
      });
      for (const ref of ["42", "!42", "mr:42", "app!42", "group/app!42"]) {
        expect(yield* mrIdIn(ref, "/legacy-reference-checkout", run)).toBe(
          "gitlab.example.com/group/app!42",
        );
      }
    }),
  ));

test("a checkout's forge is its origin's, else its upstream's, whatever else it has", () =>
  runEffect(
    Effect.gen(function* () {
      const here = (table: Record<string, { stdout?: string }>) =>
        Effect.map(forgeHere("/w", runner(table)), (found) =>
          found.ok ? [found.forge.name, found.project] : found.reason,
        );
      expect(
        yield* here({
          "git remote get-url origin": { stdout: "git@github.com:cego/collie.git\n" },
          "git remote get-url gitlab": { stdout: "git@gitlab.cego.dk:mk/collie.git\n" },
        }),
      ).toEqual(["github", "github.com/cego/collie"]);
      expect(
        yield* here({
          "git remote get-url upstream": { stdout: "https://gitlab.cego.dk/cego/x.git" },
        }),
      ).toEqual(["gitlab", "gitlab.cego.dk/cego/x"]);
      expect(yield* here({})).toBe("this repo has no remote");
      expect(
        yield* here({ "git remote get-url origin": { stdout: "git@bitbucket.org:a/b.git" } }),
      ).toBe("bitbucket.org is neither GitHub nor GitLab");
    }),
  ));

test("the assignee is the configured one, else whoever the forge's CLI is logged in as", () =>
  runEffect(
    Effect.gen(function* () {
      const glab = fakeForge("gitlab", {
        installed: true,
        loggedIn: [FORGE_HOST.gitlab],
        login: "mk",
        mrs: [],
      });
      const ask = (configured: string | undefined, fake: typeof glab) =>
        resolveAssignee(rig.projectDir, configured, gitlab, fake.run, PROJECT.gitlab).pipe(
          Effect.provide(fake.layer),
        );
      expect(yield* ask("someone-else", glab)).toBe("someone-else");
      expect(yield* ask("  ", glab)).toBe("mk");
      expect(yield* ask(undefined, glab)).toBe("mk");
      expect(
        yield* ask(
          undefined,
          fakeForge("gitlab", { installed: true, loggedIn: [], login: null, mrs: [] }),
        ),
      ).toBeNull();
    }),
  ));

test("Linear ids come from the work source and the branch, deduplicated", () =>
  runEffect(
    Effect.gen(function* () {
      const git = runner({
        "git rev-parse --abbrev-ref HEAD": { stdout: "feature/FRO-149-modal\n" },
      });

      expect(
        yield* linearIssues(
          {
            cwd: rig.projectDir,
            inputs: { plan: "FRO-149", plan_kind: "linear" },
            strategies: { plan: "work-source" },
          },
          git,
        ),
      ).toEqual(["FRO-149"]);

      expect(
        yield* linearIssues(
          { cwd: rig.projectDir, inputs: { plan: "make it nicer", plan_kind: "text" } },
          git,
        ),
      ).toEqual(["FRO-149"]);
    }),
  ));

test("a branch with no ticket and a work source with none yields no ids", () =>
  runEffect(
    Effect.gen(function* () {
      const git = runner({ "git rev-parse --abbrev-ref HEAD": { stdout: "add-a-picker\n" } });
      expect(yield* linearIssues({ cwd: rig.projectDir, inputs: {} }, git)).toEqual([]);
    }),
  ));

const ORIGIN = {
  gitlab: "git@gitlab.example.com:group/app.git",
  github: "git@github.com:owner/repo.git",
};

for (const name of ["gitlab", "github"] as const) {
  const checkout: (over?: Partial<ForgeModel>) => ForgeModel = (over = {}) => ({
    installed: true,
    loggedIn: [FORGE_HOST[name]],
    login: "me",
    origin: ORIGIN[name],
    branch: "me/FRO-149-modal",
    mrs: [{ project: PROJECT[name], iid: "30", state: "closed" }],
    ...over,
  });
  const prepare = (model: ForgeModel, assignees = {}) => {
    const fake = fakeForge(name, model);
    return prepareMergeRequest({ cwd: rig.projectDir, assignees }, fake.run).pipe(
      Effect.provide(fake.layer),
    );
  };

  test(`a merge request from a ${name} checkout is that forge's, with its login and template`, () =>
    runEffect(
      Effect.gen(function* () {
        const other = name === "gitlab" ? "github" : "gitlab";
        const ready = yield* prepare(checkout(), { [other]: "someone-else" });
        expect(ready).toMatchObject({
          ok: true,
          provider: name,
          forge: name === "gitlab" ? "GitLab" : "GitHub",
          noun: name === "gitlab" ? "merge request" : "pull request",
          assignee: "me",
          template: "",
          issues: ["FRO-149"],
          existing: "",
          autoMerge: false,
          branch: "me/FRO-149-modal",
          url:
            name === "gitlab"
              ? "https://gitlab.example.com/group/app"
              : "https://github.com/owner/repo",
        });
        expect((yield* prepare(checkout(), { [name]: "lander" })).assignee).toBe("lander");
      }),
    ));

  test(`a ${name} branch's open merge request is the one to update, auto-merge and all`, () =>
    runEffect(
      Effect.gen(function* () {
        const open = {
          project: PROJECT[name],
          iid: "31",
          state: "open",
          sourceBranch: "me/FRO-149-modal",
        } as const;
        const ready = yield* prepare(checkout({ mrs: [{ ...open, autoMerge: true }] }));
        expect(ready.existing).toContain("31");
        expect(ready.autoMerge).toBe(true);
      }),
    ));

  test(`a ${name} checkout with no CLI, no login, or no forge cannot open one, and says why`, () =>
    runEffect(
      Effect.gen(function* () {
        expect((yield* prepare(checkout({ installed: false }))).reason).toBe(
          `${CLI[name]} is not installed`,
        );
        expect(yield* prepare(checkout({ loggedIn: [] }))).toMatchObject({
          reason: `${CLI[name]} is not logged in to ${FORGE_HOST[name]}`,
          cause: "login-missing",
        });
        expect(yield* prepare(checkout({ origin: "git@bitbucket.org:a/b.git" }))).toMatchObject({
          ok: false,
          reason: "bitbucket.org is neither GitHub nor GitLab",
        });
      }),
    ));

  test(`a ${name} login lookup outage keeps delivery recoverable`, () =>
    runEffect(
      Effect.gen(function* () {
        for (const httpFault of ["network", { status: 503 }] as const) {
          expect(yield* prepare(checkout({ httpFault }))).toMatchObject({
            ok: false,
            cause: "forge-unavailable",
          });
        }
      }),
    ));
}

test("an MR url names its project and iid", () => {
  expect(parseMrUrl("https://gitlab.cego.dk/cego/sub/deep/-/merge_requests/7\n")).toEqual({
    project: "gitlab.cego.dk/cego/sub/deep",
    iid: "7",
  });
  expect(parseMrUrl("https://gitlab.cego.dk/cego/x")).toBeNull();
});

test("an MR target carries host, group and project, and reads back", () => {
  expect(mrTarget("gitlab.cego.dk/cego/herdr-plugin", "42")).toBe(
    "mr:gitlab.cego.dk/cego/herdr-plugin!42",
  );
  expect(parseMrTarget("mr:gitlab.cego.dk/cego/herdr-plugin!42")).toEqual({
    project: "gitlab.cego.dk/cego/herdr-plugin",
    iid: "42",
  });
  expect(mrTarget(null, "42")).toBe("mr:42");
  expect(parseMrTarget("mr:42")).toEqual({ project: null, iid: "42" });
  expect(parseMrTarget("worktree")).toBeNull();
  expect(parseMrTarget("branch:main...x")).toBeNull();
  expect(parseMrTarget("mr:cego/x!")).toBeNull();
  expect(parseMrTarget("mr:cego/x")).toBeNull();

  expect(repoArgs("cego/x")).toEqual(["--repo", "cego/x"]);
  expect(repoArgs(null)).toEqual([]);
  expect(hostOf("gitlab.cego.dk/cego/x")).toBe("gitlab.cego.dk");
  expect(hostOf("cego/x")).toBeNull();
  expect(hostOf(null)).toBeNull();
});

test("a project is read out of either remote shape", () => {
  const want = "gitlab.cego.dk/cego/herdr-plugin";
  expect(projectFromRemote("git@gitlab.cego.dk:cego/herdr-plugin.git")).toBe(want);
  expect(projectFromRemote("https://gitlab.cego.dk/cego/herdr-plugin.git")).toBe(want);
  expect(projectFromRemote("https://gitlab.cego.dk/cego/herdr-plugin")).toBe(want);
  expect(projectFromRemote("ssh://git@gitlab.cego.dk/cego/herdr-plugin.git")).toBe(want);
  expect(projectFromRemote("git@gitlab.cego.dk:cego/sub/deep.git")).toBe(
    "gitlab.cego.dk/cego/sub/deep",
  );
  expect(projectFromRemote("")).toBeNull();
  expect(projectFromRemote("/srv/git/bare.git")).toBeNull();
});

test("a step pointed at a project needs glab logged in to that host, not a checkout", () => {
  const fake = fakeForge("gitlab", {
    installed: true,
    loggedIn: ["gitlab.cego.dk"],
    login: "me",
    mrs: [],
  });
  return runEffect(
    Effect.gen(function* () {
      const ready = yield* gitlabForProject("gitlab.cego.dk/cego/x", "/not/a/repo", fake.run);

      expect(ready.ok).toBe(true);
      expect(Arr.filter(fake.calls, Str.startsWith("git "))).toEqual([]);
    }).pipe(Effect.provide(fake.layer)),
  );
});

test("not logged in to that host says so, and no project leaves the checkout to detection", () => {
  const fake = fakeForge("gitlab", { installed: true, loggedIn: [], login: null, mrs: [] });
  return runEffect(
    Effect.gen(function* () {
      expect((yield* gitlabForProject("gitlab.cego.dk/cego/x", "/x", fake.run)).reason).toBe(
        "glab is not logged in to gitlab.cego.dk",
      );
      expect(yield* gitlabForProject(null, "/x", fake.run)).toEqual({ ok: true, reason: "" });
    }).pipe(Effect.provide(fake.layer)),
  );
});

const ALL_NULL = `{
  "iid": 9,
  "title": null,
  "state": null,
  "author": null,
  "source_branch": null,
  "target_branch": null,
  "sha": null,
  "updated_at": null,
  "web_url": null,
  "head_pipeline": null,
  "pipeline": null,
  "blocking_discussions_resolved": null,
  "user_notes_count": null,
  "approvals_required": null,
  "approvals_left": null
}`;

const MR_JSON = stringifyJson({
  iid: 42,
  title: "Make the tab an application",
  state: "opened",
  draft: false,
  author: { username: "mk" },
  source_branch: "collie-app",
  target_branch: "master",
  sha: "0123456789abcdef0123456789abcdef01234567",
  updated_at: "2026-09-02T11:00:00.000Z",
  web_url: "https://gitlab.example.com/g/p/-/merge_requests/42",
  head_pipeline: { status: "success" },
  blocking_discussions_resolved: false,
  user_notes_count: 7,
  approvals_required: 2,
  approvals_left: 1,
});

function recorder(table: Record<string, { code?: number; stdout?: string }>) {
  const calls: Array<Array<string>> = [];
  const run = (cmd: string, args: Array<string>) => {
    calls.push([cmd, ...args]);
    const key = `${cmd} ${Arr.join(args, " ")}`;
    const hit = table[key] ?? table[`${cmd} ${args[0]}`];
    return Effect.succeed({ code: hit?.code ?? (hit ? 0 : 1), stdout: hit?.stdout ?? "" });
  };
  return { run, calls };
}

const READY = { "glab config get token --host gitlab.example.com": { stdout: "glpat-test\n" } };

const viewOf = (iid: string, host = "gitlab.example.com") =>
  `glab api --hostname ${host} -X GET projects/g%2Fp/merge_requests/${iid}`;

const detailsOver = (ref: { project: string; iid: string }, glab: ReturnType<typeof recorder>) =>
  mrDetails(ref, "/w/p", glab.run).pipe(Effect.provide(forgeHttpOver(glab.run)));

test("a merge request answers the whole panel from one read of it", () =>
  runEffect(
    Effect.gen(function* () {
      const glab = recorder({
        ...READY,
        [viewOf("42")]: { stdout: MR_JSON },
      });

      const details = yield* detailsOver({ project: "gitlab.example.com/g/p", iid: "42" }, glab);

      expect(details._tag).toBe("Details");
      if (details._tag !== "Details") {
        return;
      }
      expect(details.iid).toBe("42");
      expect(details.title).toBe("Make the tab an application");
      expect(details.state).toBe("opened");
      expect(details.author).toBe("mk");
      expect(details.sourceBranch).toBe("collie-app");
      expect(details.targetBranch).toBe("master");
      expect(details.pipeline).toBe("success");
      expect(details.approvals).toBe("1 of 2 still needed");
      expect(details.unresolved).toBe(true);
      expect(details.notes).toBe(7);
      expect(details.headSha).toBe("0123456");
      expect(details.updatedAt).toBe(epochMs("2026-09-02T11:00:00.000Z"));
      expect(details.url).toBe("https://gitlab.example.com/g/p/-/merge_requests/42");

      expect(Arr.filter(glab.calls, (c) => Arr.join(c, " ") === viewOf("42"))).toHaveLength(1);
    }),
  ));

test("no login and a dead merge request each come back as one stated line", () =>
  runEffect(
    Effect.gen(function* () {
      const ref = { project: "gitlab.example.com/g/p", iid: "42" };

      expect(yield* detailsOver(ref, recorder({}))).toEqual({
        _tag: "Unavailable",
        reason:
          "could not read gitlab.example.com/g/p!42: glab is not logged in to gitlab.example.com",
      });

      expect(yield* detailsOver(ref, recorder({ ...READY, [viewOf("42")]: { code: 1 } }))).toEqual({
        _tag: "Unavailable",
        reason: "could not read gitlab.example.com/g/p!42: GitLab answered 404: 404",
        transient: false,
      });

      expect(
        yield* detailsOver(ref, recorder({ ...READY, [viewOf("42")]: { stdout: "[]" } })),
      ).toEqual({
        _tag: "Unavailable",
        reason:
          "could not read gitlab.example.com/g/p!42: GitLab answered projects/g%2Fp/merge_requests/42 in a shape Collie does not read",
        transient: undefined,
      });
    }),
  ));

test("a real merge request decodes, nulls and absent approvals and all", () =>
  runEffect(
    Effect.gen(function* () {
      // WARNING: GitLab sends pipeline: null for a merge request with no second pipeline; the schema must accept null.
      const fs = yield* FileSystem.FileSystem;
      const real = yield* fs.readFileString("test/support/mr-view.json");
      const glab = recorder({
        ...READY,
        [viewOf("17")]: { stdout: real },
      });

      const details = yield* detailsOver({ project: "gitlab.example.com/g/p", iid: "17" }, glab);

      expect(details._tag).toBe("Details");
      if (details._tag !== "Details") {
        return;
      }
      expect(details.iid).toBe("17");
      expect(details.state).toBe("opened");
      expect(details.author).toBe("mk");
      expect(details.sourceBranch).toBe("collie-app");
      expect(details.pipeline).toBe("skipped");
      expect(details.unresolved).toBe(false);
      expect(details.approvals).toBe("");
      expect(details.headSha).toBe("a40caaf");
    }),
  ));

test("a required-but-unknown approval count says what is required, not that none approved", () =>
  runEffect(
    Effect.gen(function* () {
      const glab = recorder({
        ...READY,
        [viewOf("8")]: {
          stdout: `{ "iid": 8, "approvals_required": 2 }`,
        },
      });

      const details = yield* detailsOver({ project: "gitlab.example.com/g/p", iid: "8" }, glab);

      if (details._tag !== "Details") {
        throw new Error("expected details");
      }
      expect(details.approvals).toBe("2 approval(s) required");
    }),
  ));

test("a null where a value could have been is the same as no value", () =>
  runEffect(
    Effect.gen(function* () {
      const glab = recorder({
        ...READY,
        [viewOf("9")]: { stdout: ALL_NULL },
      });

      const details = yield* detailsOver({ project: "gitlab.example.com/g/p", iid: "9" }, glab);

      expect(details._tag).toBe("Details");
      if (details._tag !== "Details") {
        return;
      }
      expect(details.iid).toBe("9");
      expect(details.title).toBe("");
      expect(details.pipeline).toBe("");
      expect(details.approvals).toBe("");
      expect(details.unresolved).toBe(false);
      expect(details.updatedAt).toBe(0);
    }),
  ));

test("a pipeline's status is read from GitLab by its address", () => {
  const fake = fakeForge("gitlab", {
    installed: true,
    loggedIn: ["gitlab.example.com"],
    login: "me",
    mrs: [],
    runs: { "77": { status: "failed" } },
  });
  return runEffect(
    Effect.gen(function* () {
      const status = (url: string) => gitlab.runStatus(url, "/w", fake.run);
      expect(yield* status("https://gitlab.example.com/g/p/-/pipelines/77")).toBe("failed");
      expect(yield* status("https://gitlab.example.com/g/p/-/pipelines/77/failures")).toBe(
        "failed",
      );
      expect(yield* status("https://gitlab.example.com/g/p/-/pipelines/78")).toBeNull();
      expect(yield* status("https://gitlab.example.com/g/p/-/merge_requests/1")).toBeNull();
      expect(Arr.map(fake.requests, (one) => one.url)).toEqual([
        "https://gitlab.example.com/api/v4/projects/g%2Fp/pipelines/77",
        "https://gitlab.example.com/api/v4/projects/g%2Fp/pipelines/77",
        "https://gitlab.example.com/api/v4/projects/g%2Fp/pipelines/78",
      ]);
    }).pipe(Effect.provide(fake.layer)),
  );
});

test("a command's answer is its stdout, and a human is told both streams", () =>
  runEffect(
    Effect.gen(function* () {
      const ran = yield* shell("sh", ["-c", "echo answer; echo warning >&2; exit 3"], rig.root);

      expect(ran).toEqual({ code: 3, stdout: "answer\n", stderr: "warning\n" });
      expect(whatItSaid(ran)).toBe("answer\nwarning");
    }),
  ));

for (const name of ["gitlab", "github"] as const) {
  test(`a signed ${name} review posts once at its current open head`, () =>
    runEffect(
      Effect.gen(function* () {
        const fake = fakeForge(name, {
          installed: true,
          loggedIn: [FORGE_HOST[name]],
          login: "me",
          mrs: [{ project: PROJECT[name], iid: "30", state: "open", head: "reviewed-head" }],
        });
        const options = {
          target: mrTarget(PROJECT[name], "30"),
          cwd: "/w",
          body: "Findings",
          review: { runId: "run-review", head: "reviewed-head", round: 1 },
        };
        expect((yield* postNote(options, fake.run).pipe(Effect.provide(fake.layer))).ok).toBe(true);
        expect((yield* postNote(options, fake.run).pipe(Effect.provide(fake.layer))).ok).toBe(true);
        expect(Rec.values(fake.model().notes ?? {}).flat()).toHaveLength(1);
      }),
    ));
  test(`a signed ${name} review is refused when its head moved or the merge request ended`, () =>
    runEffect(
      Effect.gen(function* () {
        for (const current of [
          { state: "open" as const, head: "new-head", expectedRefusal: "superseded" as const },
          {
            state: "closed" as const,
            head: "reviewed-head",
            expectedRefusal: "permanent" as const,
          },
          {
            state: "merged" as const,
            head: "reviewed-head",
            expectedRefusal: "permanent" as const,
          },
        ]) {
          const fake = fakeForge(name, {
            installed: true,
            loggedIn: [FORGE_HOST[name]],
            login: "me",
            mrs: [{ project: PROJECT[name], iid: "30", state: current.state, head: current.head }],
          });
          const posted = yield* postNote(
            {
              target: mrTarget(PROJECT[name], "30"),
              cwd: "/w",
              body: "Findings",
              review: { runId: "run-0036fe24", head: "reviewed-head", round: 1 },
            },
            fake.run,
          ).pipe(Effect.provide(fake.layer));
          expect(posted.ok).toBe(false);
          expect(posted.message).toContain("no review posted");
          expect(posted.refusal).toBe(current.expectedRefusal);
          if (current.expectedRefusal === "superseded") {
            expect(posted.superseded).toBe("new-head");
          } else {
            expect(posted.superseded).toBeUndefined();
          }
          expect(fake.model().notes ?? {}).toEqual({});
        }
      }),
    ));

  test(`a ${name} merge request assigned to whoever posts is theirs to fix, so nothing is posted`, () =>
    runEffect(
      Effect.gen(function* () {
        const fake = fakeForge(name, {
          installed: true,
          loggedIn: [FORGE_HOST[name]],
          login: "me",
          mrs: [{ project: PROJECT[name], iid: "30", state: "open", assignees: ["me"] }],
        });
        const target = mrTarget(PROJECT[name], "30");
        const posted = yield* postNote({ target, cwd: "/w", body: "LGTM" }, fake.run).pipe(
          Effect.provide(fake.layer),
        );
        expect(posted).toEqual({
          ok: false,
          message: `${target} is assigned to you, so its findings are yours to fix rather than to post`,
          refusal: "permanent",
        });
        expect(fake.model().notes ?? {}).toEqual({});
      }),
    ));

  test(`a non-MR target is refused as permanent and a temporary ${name} failure as transient`, () =>
    runEffect(
      Effect.gen(function* () {
        const fake = fakeForge(name, {
          installed: true,
          loggedIn: [FORGE_HOST[name]],
          login: "me",
          httpFault: { status: 503, message: "service unavailable" },
          mrs: [{ project: PROJECT[name], iid: "30", state: "open", head: "reviewed-head" }],
        });
        const notMr = yield* postNote(
          { target: "branch:main", cwd: "/w", body: "LGTM" },
          fake.run,
        ).pipe(Effect.provide(fake.layer));
        expect(notMr.ok).toBe(false);
        expect(notMr.refusal).toBe("permanent");

        const transient = yield* postNote(
          {
            target: mrTarget(PROJECT[name], "30"),
            cwd: "/w",
            body: "Findings",
            review: { runId: "run-0036fe24", head: "reviewed-head", round: 1 },
          },
          fake.run,
        ).pipe(Effect.provide(fake.layer));
        expect(transient.ok).toBe(false);
        expect(transient.refusal).toBe("transient");
      }),
    ));
}

test("posting checks the login on the target's GitLab host", () =>
  runEffect(
    Effect.gen(function* () {
      const target = "mr:gitlab.other.com/g/p!42";
      const glab = recorder({
        "glab --version": { stdout: "glab" },
        "glab auth status --hostname gitlab.other.com": { stdout: "logged in" },
        "glab config get token --host gitlab.other.com": { stdout: "glpat-other\n" },
        "glab api --hostname gitlab.other.com -X GET user": {
          stdout: '{"id":1,"username":"other-me"}',
        },
        [viewOf("42", "gitlab.other.com")]: {
          stdout: '{"state":"opened","assignees":[{"username":"other-me"}]}',
        },
        "glab mr": { stdout: "" },
      });
      expect(
        yield* postNote({ target, cwd: "/w", body: "LGTM" }, glab.run).pipe(
          Effect.provide(forgeHttpOver(glab.run)),
        ),
      ).toEqual({
        ok: false,
        message: `${target} is assigned to you, so its findings are yours to fix rather than to post`,
        refusal: "permanent",
      });
      expect(Arr.some(glab.calls, (call) => call[2] === "note" || call[2] === "approve")).toBe(
        false,
      );
    }),
  ));

test("a legacy bare merge request never becomes a GitHub pull request", () =>
  runEffect(
    Effect.gen(function* () {
      const fake = fakeForge("github", {
        installed: true,
        loggedIn: ["github.com"],
        login: "me",
        origin: "git@github.com:owner/repo.git",
        mrs: [{ project: "github.com/owner/repo", iid: "42", state: "open" }],
      });
      const reason = "mr:42 is a GitLab target, but this checkout is on GitHub";
      expect(
        yield* postNote({ target: "mr:42", cwd: "/w", body: "LGTM" }, fake.run).pipe(
          Effect.provide(fake.layer),
        ),
      ).toEqual({ ok: false, message: reason, refusal: "permanent" });
      expect(
        yield* prepareMergeRequest({ target: "mr:42", cwd: rig.projectDir }, fake.run).pipe(
          Effect.provide(fake.layer),
        ),
      ).toMatchObject({ ok: false, reason });
      expect(fake.model().notes ?? {}).toEqual({});
    }),
  ));

test("a bare !42 is posted on the Flock's GitLab even where its name does not say gitlab", () =>
  runEffect(
    Effect.gen(function* () {
      const fake = fakeForge("gitlab", {
        installed: true,
        loggedIn: ["code.example.com"],
        login: "me",
        origin: "git@code.example.com:group/app.git",
        mrs: [{ project: "code.example.com/group/app", iid: "42", state: "open" }],
      });
      const post = (options: { readonly gitlabHost?: string }) =>
        postNote({ target: "mr:42", cwd: "/w", body: "LGTM", ...options }, fake.run).pipe(
          Effect.provide(fake.layer),
        );
      expect((yield* post({})).message).toBe("code.example.com is neither GitHub nor GitLab");
      expect((yield* post({ gitlabHost: "code.example.com" })).ok).toBe(true);
    }),
  ));

test("whether a branch's merge request merges itself is unknown, not no, where its forge cannot say", () =>
  runEffect(
    Effect.gen(function* () {
      const asked = (listed: { code?: number; stdout?: string }) => {
        const run = runner({
          "git remote get-url origin": { stdout: "git@gitlab.example.com:group/app.git\n" },
          "git symbolic-ref -q HEAD": { stdout: "refs/heads/feature\n" },
          "glab config": { stdout: "glpat-test\n" },
          "glab api": listed,
        });
        return Effect.result(autoMergingHere("/w", run)).pipe(Effect.provide(forgeHttpOver(run)));
      };
      const merging = yield* asked({
        stdout:
          '[{"iid":3,"web_url":"https://u/3","merge_when_pipeline_succeeds":true,"state":"opened","created_at":"2026-10-20T12:00:00Z"}]',
      });
      expect(merging).toMatchObject({ _tag: "Success", success: "https://u/3" });
      expect(yield* asked({ stdout: "[]" })).toMatchObject({ _tag: "Success", success: null });
      const unread = yield* asked({ code: 1 });
      expect(unread._tag).toBe("Failure");
      expect(unread._tag === "Failure" ? unread.failure : "").toContain(
        "could not list gitlab.example.com/group/app's merge requests",
      );
    }),
  ));

const HEAD = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
const EARLIER = "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f";
const BASE = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const START = "cccccccccccccccccccccccccccccccccccccccc";
const EARLIER_BASE = "dddddddddddddddddddddddddddddddddddddddd";
const EARLIER7 = pipe(EARLIER, Str.slice(0, 7));
const HEAD7 = pipe(HEAD, Str.slice(0, 7));

interface VersionEntry {
  readonly old_path?: string;
  readonly new_path?: string;
  readonly a_mode?: string;
  readonly b_mode?: string;
  readonly new_file?: boolean;
  readonly renamed_file?: boolean;
  readonly deleted_file?: boolean;
  readonly diff?: string;
  readonly too_large?: boolean;
  readonly collapsed?: boolean;
}

const ref = (forge: MrForge) => ({ project: PROJECT[forge], iid: "30" });

const served = (forge: MrForge, routes: ReadonlyArray<readonly [string, unknown]>) => {
  const fake = fakeForge(forge, {
    installed: true,
    loggedIn: [FORGE_HOST[forge]],
    login: "me",
    mrs: [],
  });
  const asked: Array<string> = [];
  const layer = forgeHttpTest(fake.run, (url, init) => {
    const path = decodeURIComponent(new URL(url).pathname);
    const hit = Arr.findFirst(routes, ([route]) => pipe(path, Str.endsWith(route)));
    if (hit._tag === "None") {
      return fake.fetch(url, init);
    }
    asked.push(path);
    return Promise.resolve(Response.json(hit.value[1]));
  });
  const read = (head: string | null) =>
    FORGES[forge].changeDiff(ref(forge), head, "/w").pipe(Effect.provide(layer));
  return { read, asked };
};

const version = (id: number, head: string, base: string) => ({
  id,
  head_commit_sha: head,
  base_commit_sha: base,
  start_commit_sha: START,
});

const entry = (over: VersionEntry) => ({
  old_path: "src/a.ts",
  new_path: "src/a.ts",
  a_mode: "100644",
  b_mode: "100644",
  new_file: false,
  renamed_file: false,
  deleted_file: false,
  diff: "",
  ...over,
});

const gitlabVersions = (
  diffs: ReadonlyArray<VersionEntry>,
  over: { readonly state?: string; readonly real_size?: string } = {},
) =>
  [
    ["merge_requests/30/versions", [version(2, HEAD, BASE), version(1, EARLIER, EARLIER_BASE)]],
    [
      "merge_requests/30/versions/2",
      { ...version(2, HEAD, BASE), state: "collected", real_size: "5", diffs, ...over },
    ],
    [
      "merge_requests/30/versions/1",
      {
        ...version(1, EARLIER, EARLIER_BASE),
        state: "collected",
        real_size: "1",
        diffs: [entry({ diff: "@@ -1 +1 @@\n-old\n+earlier\n" })],
      },
    ],
  ] as const;

test("gitlab: a change's diff is the version at its head, with git's own headers for renames, binaries and modes", () =>
  runEffect(
    Effect.gen(function* () {
      const gitlab = served(
        "gitlab",
        gitlabVersions([
          entry({ diff: "@@ -1,2 +1,2 @@\n keep\n-old\n+new\n" }),
          entry({
            old_path: "src/new.ts",
            new_path: "src/new.ts",
            new_file: true,
            a_mode: "0",
            diff: "@@ -0,0 +1 @@\n+hello\n",
          }),
          entry({
            old_path: "gone.txt",
            new_path: "gone.txt",
            deleted_file: true,
            b_mode: "0",
            diff: "@@ -1 +0,0 @@\n-bye\n",
          }),
          entry({ old_path: "src/old.ts", new_path: "src/moved.ts", renamed_file: true, diff: "" }),
          entry({
            old_path: "logo.png",
            new_path: "logo.png",
            diff: "Binary files a/logo.png and b/logo.png differ\n",
          }),
          entry({ old_path: "big.json", new_path: "big.json", too_large: true }),
          entry({ old_path: "gen.ts", new_path: "gen.ts", collapsed: true }),
        ]),
      );
      const read = yield* gitlab.read(null);
      expect(read).toMatchObject({
        _tag: "ChangeDiff",
        base: BASE,
        start: START,
        head: HEAD,
        omitted: null,
      });
      if (read._tag !== "ChangeDiff") {
        return;
      }
      expect(
        Arr.map(read.files, (one) => [one.path, one.oldPath, one.status, one.added, one.removed]),
      ).toEqual([
        ["src/a.ts", "src/a.ts", "modified", 1, 1],
        ["src/new.ts", "src/new.ts", "added", 1, 0],
        ["gone.txt", "gone.txt", "deleted", 0, 1],
        ["src/moved.ts", "src/old.ts", "renamed", 0, 0],
        ["logo.png", "logo.png", "modified", null, null],
        ["big.json", "big.json", "modified", null, null],
        ["gen.ts", "gen.ts", "modified", null, null],
      ]);
      expect(read.files[0]?.patch).toBe(
        "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n",
      );
      expect(read.files[1]?.patch).toBe(
        "diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+hello\n",
      );
      expect(read.files[2]?.patch).toBe(
        "diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n",
      );
      expect(read.files[3]?.patch).toBe(
        "diff --git a/src/old.ts b/src/moved.ts\nrename from src/old.ts\nrename to src/moved.ts\n",
      );
      expect(read.files[4]?.patch).toBe(
        "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n",
      );
      expect(Arr.map(read.files, (one) => one.omitted)).toEqual([
        null,
        null,
        null,
        null,
        null,
        "GitLab does not show this file's diff: it is too large",
        "GitLab collapsed this file's diff; it shows it on request",
      ]);
      expect(read.files[5]?.patch).toBe("diff --git a/big.json b/big.json\n");
    }),
  ));

test("gitlab: a recorded head opens its own version and base, never the current one, and a head with no version is said", () =>
  runEffect(
    Effect.gen(function* () {
      const gitlab = served(
        "gitlab",
        gitlabVersions([entry({ diff: "@@ -1 +1 @@\n-old\n+new\n" })]),
      );
      const earlier = yield* gitlab.read(EARLIER7);
      expect(earlier).toMatchObject({ _tag: "ChangeDiff", head: EARLIER, base: EARLIER_BASE });
      expect(earlier._tag === "ChangeDiff" && earlier.files[0]?.patch).toContain("+earlier");
      expect(gitlab.asked).not.toContain("/api/v4/projects/group/app/merge_requests/30/versions/2");

      const gone = yield* gitlab.read("9999999");
      expect(gone).toEqual({
        _tag: "Unavailable",
        reason: "GitLab keeps no version of gitlab.example.com/group/app!30 at 9999999",
      });
      expect(yield* gitlab.read("not a sha")).toMatchObject({ _tag: "Unavailable" });
    }),
  ));

test("gitlab: a version GitLab stopped collecting at its limit says so", () =>
  runEffect(
    Effect.gen(function* () {
      const gitlab = served(
        "gitlab",
        gitlabVersions([entry({ diff: "@@ -1 +1 @@\n-old\n+new\n" })], {
          state: "overflow",
          real_size: "1000+",
        }),
      );
      const read = yield* gitlab.read(null);
      expect(read._tag === "ChangeDiff" && read.omitted).toBe(
        "GitLab stopped collecting this version's files at its limit, of 1000+ changes",
      );
    }),
  ));

const pull = (changed: number) => ({
  head: { sha: HEAD },
  base: { sha: START },
  changed_files: changed,
});

const compared = (files: ReadonlyArray<unknown>, last = HEAD, total = 2) => ({
  merge_base_commit: { sha: BASE },
  total_commits: total,
  commits: [{ sha: EARLIER }, { sha: last }].slice(2 - Math.min(total, 2)),
  files,
});

test("github: a pull request's diff compares its pinned commits, and a file without a patch says why", () =>
  runEffect(
    Effect.gen(function* () {
      const files = [
        { filename: "src/a.ts", status: "modified", changes: 2, patch: "@@ -1 +1 @@\n-old\n+new" },
        {
          filename: "src/moved.ts",
          previous_filename: "src/old.ts",
          status: "renamed",
          changes: 0,
        },
        { filename: "logo.png", status: "modified", changes: 0 },
        { filename: "big.json", status: "modified", changes: 9000 },
        { filename: "gone.txt", status: "removed", changes: 1, patch: "@@ -1 +0,0 @@\n-bye" },
      ];
      const github = served("github", [
        ["repos/owner/repo/pulls/30", pull(5)],
        [`repos/owner/repo/compare/${START}...${HEAD}`, compared(files)],
      ]);
      const read = yield* github.read(null);
      expect(read).toMatchObject({
        _tag: "ChangeDiff",
        base: BASE,
        start: START,
        head: HEAD,
        omitted: null,
      });
      if (read._tag !== "ChangeDiff") {
        return;
      }
      expect(
        Arr.map(read.files, (one) => [
          one.path,
          one.oldPath,
          one.status,
          one.added,
          one.removed,
          one.omitted,
        ]),
      ).toEqual([
        ["src/a.ts", "src/a.ts", "modified", 1, 1, null],
        ["src/moved.ts", "src/old.ts", "renamed", 0, 0, null],
        [
          "logo.png",
          "logo.png",
          "modified",
          null,
          null,
          "GitHub gave no patch for this file: it is binary or empty",
        ],
        [
          "big.json",
          "big.json",
          "modified",
          null,
          null,
          "GitHub gave no patch for this file: it is too large",
        ],
        ["gone.txt", "gone.txt", "deleted", 0, 1, null],
      ]);
      expect(read.files[0]?.patch).toBe(
        "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      );
    }),
  ));

test("github: a comparison that is not the pull request's snapshot, or ends at another head, is refused", () =>
  runEffect(
    Effect.gen(function* () {
      const one = [
        { filename: "src/a.ts", status: "modified", changes: 2, patch: "@@ -1 +1 @@\n-a\n+b" },
      ];
      const unlike = served("github", [
        ["repos/owner/repo/pulls/30", pull(3)],
        [`repos/owner/repo/compare/${START}...${HEAD}`, compared(one)],
      ]);
      expect(yield* unlike.read(null)).toEqual({
        _tag: "Unavailable",
        reason:
          "GitHub's comparison shows 1 file where owner/repo#30 shows 3, so it is not that pull request's diff",
      });

      const elsewhere = served("github", [
        ["repos/owner/repo/pulls/30", pull(1)],
        [`repos/owner/repo/compare/${START}...${EARLIER7}`, compared(one, HEAD)],
      ]);
      expect(yield* elsewhere.read(EARLIER7)).toEqual({
        _tag: "Unavailable",
        reason: `GitHub's comparison ends at ${HEAD7}, not at ${EARLIER7}`,
      });

      const pinned = served("github", [
        ["repos/owner/repo/pulls/30", pull(1)],
        [`repos/owner/repo/compare/${START}...${EARLIER7}`, compared(one, EARLIER, 1)],
      ]);
      expect(yield* pinned.read(EARLIER7)).toMatchObject({ _tag: "ChangeDiff", head: EARLIER });
    }),
  ));

// WARNING: an earlier login's token stays valid at the forge, as a personal access token does after another login.
test("a change's diff is read as the Machine's login of now, and a new login without access to the project never gets the patch an earlier one read", () =>
  runEffect(
    Effect.gen(function* () {
      for (const forge of ["gitlab", "github"] as const) {
        const fake = fakeForge(forge, {
          installed: true,
          loggedIn: [FORGE_HOST[forge]],
          login: "me",
          mrs: [],
          token: "first",
        });
        const routes: ReadonlyArray<readonly [string, unknown]> =
          forge === "gitlab"
            ? gitlabVersions([entry({ diff: "@@ -1 +1 @@\n-old\n+secret\n" })])
            : ([
                ["repos/owner/repo/pulls/30", pull(1)],
                [
                  `repos/owner/repo/compare/${START}...${HEAD}`,
                  compared([
                    {
                      filename: "src/a.ts",
                      status: "modified",
                      changes: 2,
                      patch: "@@ -1 +1 @@\n-old\n+secret",
                    },
                  ]),
                ],
              ] as const);
        const sent: Array<string> = [];
        const layer = forgeHttpTest(fake.run, (url, init) => {
          const token = pipe(
            new Headers(init?.headers).get("authorization") ?? "",
            Str.replace(/^Bearer /, ""),
          );
          const path = decodeURIComponent(new URL(url).pathname);
          const hit = Arr.findFirst(routes, ([route]) => pipe(path, Str.endsWith(route)));
          if (hit._tag === "None") {
            return fake.fetch(url, init);
          }
          sent.push(token);
          return Promise.resolve(
            token === "first"
              ? Response.json(hit.value[1])
              : Response.json({ message: "404 Project Not Found" }, { status: 404 }),
          );
        });
        const [before, after] = yield* Effect.gen(function* () {
          const read = FORGES[forge].changeDiff(ref(forge), HEAD, "/w");
          const first = yield* read;
          fake.set({ ...fake.model(), token: "second" });
          return [first, yield* read] as const;
        }).pipe(Effect.provide(layer));
        expect(before._tag, forge).toBe("ChangeDiff");
        expect(after._tag, `${forge}: the new login is refused, not shown the patch`).toBe(
          "Unavailable",
        );
        expect(stringifyJson(after)).not.toContain("secret");
        expect(sent.at(-1)).toBe("second");
      }
    }),
  ));

test("github: a comparison at GitHub's 300-file limit says the rest are not shown", () =>
  runEffect(
    Effect.gen(function* () {
      const files = Arr.makeBy(300, (at) => ({
        filename: `f${at}.ts`,
        status: "modified",
        changes: 2,
        patch: "@@ -1 +1 @@\n-a\n+b",
      }));
      const github = served("github", [
        ["repos/owner/repo/pulls/30", pull(412)],
        [`repos/owner/repo/compare/${START}...${HEAD}`, compared(files)],
      ]);
      const read = yield* github.read(null);
      expect(read._tag === "ChangeDiff" && read.omitted).toBe(
        "GitHub lists at most 300 files of a comparison; owner/repo#30 changes 412",
      );
    }),
  ));
