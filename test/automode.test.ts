import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import * as Option from "effect/Option";
import { expect, test } from "bun:test";
import { Effect, FileSystem } from "effect";
import type { MrForge } from "../src/board-model";
import { autoModeBlock, autoModeFacts, startedOf } from "../src/automode";
import type { RunAuthority } from "../src/automode";
import type { ChildProcessSpawner } from "effect/process";
import { shell } from "../src/mr";
import type { Runner } from "../src/mr";
import { runEffect } from "./support/effect";
import { FORGE_HOST, fakeForge } from "./support/forge";
import type { ForgeModel } from "./support/forge";
import { GIT_QUIET } from "./support/git-quiet";

const ORIGIN = {
  gitlab: "git@gitlab.example.com:group/app.git",
  github: "git@github.com:owner/repo.git",
} as const;

const SESSION = {
  agent: "run-1-implement-build-r1",
  run: "run-1",
  workflow: "implement",
  machine: "vm-one",
  stateDir: "/state/collie",
  cwd: "/work/app",
};

const made = (forge: MrForge, branch: string) => ({
  created: [{ branch, checkout: SESSION.cwd, repository: SESSION.cwd, origin: ORIGIN[forge] }],
});

const blockFor = (
  forge: MrForge,
  own: Partial<RunAuthority> = {},
  over: Partial<ForgeModel> = {},
  commonDirs: Readonly<Record<string, string>> = {},
) =>
  Effect.gen(function* () {
    const fake = fakeForge(forge, {
      installed: true,
      loggedIn: [FORGE_HOST[forge]],
      login: "me",
      mrs: [],
      origin: ORIGIN[forge],
      branch: "me/new-work",
      ...over,
    });
    const run: Runner = (cmd, args, cwd) =>
      Arr.join(args, " ") === "rev-parse --path-format=absolute --git-common-dir"
        ? Effect.succeed({ code: 0, stdout: `${commonDirs[cwd] ?? cwd}/.git\n`, stderr: "" })
        : fake.run(cmd, args, cwd);
    const base: RunAuthority = { ...made(forge, "me/new-work"), roaming: false, started: null };
    const facts = yield* autoModeFacts(SESSION, { ...base, ...own }, run).pipe(
      Effect.provide(fake.layer),
    );
    return { block: autoModeBlock(facts), calls: fake.calls };
  });

const HISTORY = "Rewriting history on branch";

test("the block opens each list with the defaults, says entries 1 to 4, and sets no deny list", () =>
  runEffect(
    Effect.gen(function* () {
      const { block } = yield* blockFor("gitlab");
      expect(block.environment[0]).toBe("$defaults");
      expect(block.allow[0]).toBe("$defaults");
      expect(
        Arr.sortWith(
          Rec.keys(block),
          (value) => value,
          (a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0),
        ),
      ).toEqual(["allow", "environment"]);
      const [, session, checkout, collie, deliveries] = block.environment;
      expect(session).toContain("agent run-1-implement-build-r1 of Collie Run run-1");
      expect(session).toContain("Workflow implement");
      expect(session).toContain("Machine vm-one");
      expect(checkout).toContain("/work/app");
      expect(checkout).toContain(ORIGIN.gitlab);
      expect(checkout).toContain("branch me/new-work");
      expect(collie).toContain("/state/collie");
      expect(collie).toContain("collie_*");
      expect(deliveries).toContain("collie-delivery:");
      expect(deliveries).toContain("From the human");
      expect(deliveries).toContain("From <agent> of <run>");
    }),
  ));

for (const forge of ["gitlab", "github"] as const) {
  test(`a ${forge} branch the Run created and the forge says is unprotected gets the history allowance`, () =>
    runEffect(
      Effect.gen(function* () {
        const { block } = yield* blockFor(forge);
        const history = Option.getOrUndefined(
          Arr.findFirst(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY))),
        );
        expect(history).toContain("branch me/new-work of");
        expect(history).toContain(ORIGIN[forge]);
        expect(history).toContain("collie run publish run-1 --force-with-lease");
        expect(history).not.toContain("git push --force-with-lease");
        expect(block.environment[2]).toContain("which this Run's Task created");
        expect(block.environment[2]).not.toContain("protected");
      }),
    ));

  test(`a ${forge} branch the Run created that is the default branch gets no history allowance`, () =>
    runEffect(
      Effect.gen(function* () {
        const { block } = yield* blockFor(forge, made(forge, "main"), {
          branch: "main",
          defaultBranch: "main",
        });
        expect(Arr.some(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY)))).toBe(false);
        expect(block.environment[2]).toContain(
          "which the forge reports protected or could not say",
        );
      }),
    ));

  test(`a ${forge} branch whose protection cannot be read gets no history allowance`, () =>
    runEffect(
      Effect.gen(function* () {
        const { block } = yield* blockFor(forge, {}, { protectionDown: true });
        expect(Arr.some(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY)))).toBe(false);
        expect(block.environment[2]).toContain(
          "which the forge reports protected or could not say",
        );
      }),
    ));
}

test("an origin's embedded credentials never reach the block", () =>
  runEffect(
    Effect.gen(function* () {
      const token = Arr.join(["glpat", "synthetic0000000000test"], "-");
      const { block } = yield* blockFor(
        "gitlab",
        {
          created: [
            {
              branch: "me/new-work",
              checkout: SESSION.cwd,
              repository: SESSION.cwd,
              origin: "https://gitlab.example.com/group/app.git",
            },
          ],
        },
        { origin: `https://oauth2:${token}@gitlab.example.com/group/app.git` },
      );
      const text = Arr.join([...block.environment, ...block.allow], "\n");
      expect(text).not.toContain(token);
      expect(text).not.toContain("oauth2");
      expect(block.environment[2]).toContain("https://gitlab.example.com/group/app.git");
      expect(
        Option.getOrUndefined(
          Arr.findFirst(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY))),
        ),
      ).toContain("https://gitlab.example.com/group/app.git");
    }),
  ));

test("a created branch a GitLab wildcard rule or a GitHub ruleset matches gets no history allowance", () =>
  runEffect(
    Effect.gen(function* () {
      const gitlab = yield* blockFor("gitlab", made("gitlab", "release/2.0"), {
        branch: "release/2.0",
        protectedBranches: [{ name: "release/*" }],
      });
      const github = yield* blockFor("github", made("github", "release/2.0"), {
        branch: "release/2.0",
        rulesets: ["release/*"],
      });
      for (const { block } of [gitlab, github]) {
        expect(Arr.some(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY)))).toBe(false);
      }
    }),
  ));

test("a branch the Run was given, as a review's fix agent works on, gets no history allowance and asks no forge", () =>
  runEffect(
    Effect.gen(function* () {
      const { block, calls } = yield* blockFor("gitlab", { created: [] });
      expect(Arr.some(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY)))).toBe(false);
      expect(block.environment[2]).toContain("which this Run was given and did not create");
      expect(Arr.filter(calls, (call) => pipe_(call, Str.startsWith("glab")))).toEqual([]);
    }),
  ));

test("an agent working another branch than the one its Run created gets no history allowance", () =>
  runEffect(
    Effect.gen(function* () {
      const { block } = yield* blockFor("gitlab", made("gitlab", "me/other"));
      expect(Arr.some(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY)))).toBe(false);
    }),
  ));

test("a branch of the same name in another repository than the Run's checkout gets no history allowance", () =>
  runEffect(
    Effect.gen(function* () {
      const elsewhere = {
        created: [
          {
            branch: "me/new-work",
            checkout: "/work/other",
            repository: "/work/other",
            origin: ORIGIN.gitlab,
          },
        ],
      };
      const { block } = yield* blockFor("gitlab", elsewhere);
      expect(Arr.some(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY)))).toBe(false);
      expect(block.environment[2]).toContain("which this Run was given and did not create");
    }),
  ));

test("a subdirectory of the Run's checkout keeps the history allowance", () =>
  runEffect(
    Effect.gen(function* () {
      const { block } = yield* blockFor(
        "gitlab",
        {
          created: [
            {
              branch: "me/new-work",
              checkout: "/work",
              repository: "/work",
              origin: ORIGIN.gitlab,
            },
          ],
        },
        {},
        { "/work/app": "/work" },
      );
      expect(Arr.some(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY)))).toBe(true);
    }),
  ));

test("a Task's same-named branch recorded first in another repository does not hide the one this checkout's clone created", () =>
  runEffect(
    Effect.gen(function* () {
      const { block } = yield* blockFor("gitlab", {
        created: [
          {
            branch: "me/new-work",
            checkout: "/work/api",
            repository: "/work/api",
            origin: "git@gitlab.example.com:group/api.git",
          },
          {
            branch: "me/new-work",
            checkout: "/work/other",
            repository: "/work/other",
            origin: ORIGIN.gitlab,
          },
          made("gitlab", "me/new-work").created[0]!,
        ],
      });
      expect(Arr.some(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY)))).toBe(true);
      expect(block.environment[2]).toContain("which this Run's Task created.");
    }),
  ));

test("a checkout whose origin was retargeted since the Run made its branch gets no history allowance", () =>
  runEffect(
    Effect.gen(function* () {
      const { block } = yield* blockFor(
        "gitlab",
        {},
        { origin: "git@gitlab.example.com:other/app.git" },
      );
      expect(Arr.some(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY)))).toBe(false);
      expect(block.environment[2]).toContain("which this Run was given and did not create");
    }),
  ));

test("a roaming Run's checkout is detached at the default branch and gets no history allowance", () =>
  runEffect(
    Effect.gen(function* () {
      const { block } = yield* blockFor(
        "gitlab",
        { created: [], roaming: true },
        { branch: "HEAD" },
      );
      expect(block.environment[2]).toContain("detached at the default branch");
      expect(Arr.some(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY)))).toBe(false);
    }),
  ));

const git = (cwd: string, ...args: Array<string>) =>
  Effect.flatMap(shell("git", args, cwd, GIT_QUIET), (said) =>
    said.code === 0 ? Effect.void : Effect.die(said.stderr),
  );

const taskBranch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "collie-automode-" });
  const clone = `${root}/clone`;
  yield* git(root, "init", "--quiet", "--initial-branch=main", clone);
  yield* git(
    clone,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "start",
  );
  yield* git(clone, "worktree", "add", "--quiet", "-b", "me/new-work", `${root}/first`);
  yield* git(`${root}/first`, "checkout", "--quiet", "--detach");
  yield* git(clone, "worktree", "add", "--quiet", `${root}/sibling`, "me/new-work");
  yield* git(root, "clone", "--quiet", clone, `${root}/other`);
  yield* git(`${root}/other`, "checkout", "--quiet", "-b", "me/new-work");
  const authority: RunAuthority = {
    created: [
      {
        branch: "me/new-work",
        checkout: `${root}/first`,
        repository: clone,
        origin: ORIGIN.gitlab,
      },
    ],
    roaming: false,
    started: null,
  };
  const blockIn = (cwd: string) =>
    Effect.gen(function* () {
      const fake = fakeForge("gitlab", {
        installed: true,
        loggedIn: [FORGE_HOST.gitlab],
        login: "me",
        mrs: [],
        origin: ORIGIN.gitlab,
        branch: "me/new-work",
      });
      const run: Runner<ChildProcessSpawner.ChildProcessSpawner> = (cmd, args, at) =>
        args[0] === "rev-parse" ? shell(cmd, args, at, GIT_QUIET) : fake.run(cmd, args, at);
      const facts = yield* autoModeFacts({ ...SESSION, cwd }, authority, run).pipe(
        Effect.provide(fake.layer),
      );
      return autoModeBlock(facts);
    });
  return { root, clone, blockIn };
});

const historyOf = (block: { readonly allow: ReadonlyArray<string> }) =>
  Option.getOrUndefined(Arr.findFirst(block.allow, (one) => pipe_(one, Str.startsWith(HISTORY))));

test("an agent in a sibling worktree of the clone, on its Task's created branch, is cleared to publish a rebase through collie run publish", () =>
  runEffect(
    Effect.gen(function* () {
      const { root, blockIn } = yield* taskBranch;
      const block = yield* blockIn(`${root}/sibling`);
      const history = historyOf(block);
      expect(history).toContain("git rebase");
      expect(history).toContain("collie run publish run-1 --force-with-lease");
      expect(history).not.toContain("git push --force-with-lease");
      expect(block.environment[2]).toContain("branch me/new-work, which this Run's Task created.");
    }),
  ));

test("the Task's history allowance outlives the creating Run's checkout, and another clone of the same origin and branch name never gets it", () =>
  runEffect(
    Effect.gen(function* () {
      const { root, clone, blockIn } = yield* taskBranch;
      yield* git(clone, "worktree", "remove", "--force", `${root}/first`);
      expect(historyOf(yield* blockIn(`${root}/sibling`))).toBeDefined();
      const other = yield* blockIn(`${root}/other`);
      expect(historyOf(other)).toBeUndefined();
      expect(other.environment[2]).toContain("which this Run was given and did not create");
    }),
  ));

test("a human's starting words are quoted with their door, scrubbed, and cut at 2,000 characters", () =>
  runEffect(
    Effect.gen(function* () {
      const secret = Arr.join(["glpat", "synthetic0000000000test"], "-");
      const { block } = yield* blockFor("gitlab", {
        started: { door: "board", words: `Fix the login form with ${secret}` },
      });
      const request = Option.getOrUndefined(
        Arr.findFirst(block.environment, (one) => pipe_(one, Str.startsWith("The user started"))),
      );
      expect(request).toStartWith(
        'The user started this Run from the board with: "Fix the login form',
      );
      expect(request).not.toContain(secret);
      expect(Arr.some(block.allow, (one) => pipe_(one, Str.includes("starting words")))).toBe(true);

      const long = yield* blockFor("gitlab", {
        started: { door: "chat", words: pipe_("x", Str.repeat(2500)) },
      });
      const cut = Option.getOrUndefined(
        Arr.findFirst(long.block.environment, (one) =>
          pipe_(one, Str.startsWith("The user started")),
        ),
      );
      expect(cut).toContain(pipe_("x", Str.repeat(2000)));
      expect(cut).not.toContain(pipe_("x", Str.repeat(2001)));
      expect(cut).toContain("cut at 2,000 characters");
    }),
  ));

test("a Run no human started has no request entry and no intent allowance", () =>
  runEffect(
    Effect.gen(function* () {
      const { block } = yield* blockFor("gitlab", { started: null });
      expect(
        Arr.some(block.environment, (one) => pipe_(one, Str.startsWith("The user started"))),
      ).toBe(false);
      expect(Arr.some(block.allow, (one) => pipe_(one, Str.includes("starting words")))).toBe(
        false,
      );
    }),
  ));

test("only a human door or chat starts a Run with words: an agent, a Schedule or a script does not", () => {
  const input = { work: "Fix the login form", retries: 2 };
  expect(startedOf("desktop", undefined, input, { note: "as typed" })).toEqual({
    door: "desktop",
    words: "as typed\nFix the login form",
  });
  expect(startedOf("chat", "fix login please", input, undefined)).toEqual({
    door: "chat",
    words: "fix login please",
  });
  for (const origin of ["agent", "schedule", "cli", "driver", "host"]) {
    expect(startedOf(origin, "said", input, undefined)).toBeUndefined();
  }
});
