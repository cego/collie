import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { expect, test } from "bun:test";
import { Config, Effect, FileSystem, Option, Schema, flow, Result } from "effect";
import { FakeBin } from "./support/bin";
import { exec } from "./support/command";
import { runEffect, suiteEnv } from "./support/effect";
import { forgeOnPath, serveForges } from "./support/forge";
import { stopHost, until } from "./support/host";
import { collie, proves } from "./support/world";
import { installFakeSkills } from "./support/defs";
import { kill, marked } from "./support/sweep";
import { offlineToolchain, testBunfig } from "./support/packages";
import { readIntent, seedIntent, writeIntent } from "../src/intent";
import { appendMetric } from "../src/metrics";
import { appendUsage, recordFrom } from "../src/usage-ledger";
import { hosted, settledRun } from "./support/hosted";
import { evidenceDir, TOOLCHAIN } from "../src/engine";
import { connect, frontDoor, socketOf } from "../src/host";
import { recordsAt } from "./support/records";
import { readAudit, recordAudit } from "../src/audit";
import { appendCard } from "../src/cards";
import { recordLaunch } from "../src/launches";
import type { Comparison } from "../src/trial-model";
import { VerifySpecSchema } from "../src/verify-spec";
import { callTool } from "../src/tools";
import { readEnv } from "../src/env";

const root = new URL("../", import.meta.url).pathname;
const join = (...parts: Array<string>) => pipe_(Arr.join(parts, "/"), Str.replaceAll(/\/+/g, "/"));

const CliEnvelope = Schema.fromJsonString(
  Schema.Struct({
    ok: Schema.Boolean,
    data: Schema.optional(Schema.Unknown),
    error: Schema.optional(
      Schema.Struct({
        code: Schema.String,
        message: Schema.optional(Schema.String),
        details: Schema.Record(Schema.String, Schema.Unknown),
      }),
    ),
  }),
);

// WARNING: Everything run for the directory ends before it is removed: a host still starting recreates it.
const cliHome = Effect.fn("test.cliHome")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const suite = yield* suiteEnv;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-cli-" });
  const state = join(dir, "state");
  const bound = () => marked(suite.COLLIE_TEST_ROOT, { COLLIE_STATE_DIR: state });
  yield* Effect.addFinalizer(() =>
    Effect.ignore(stopHost(state)).pipe(
      Effect.andThen(
        until(
          () =>
            Effect.sync(() => {
              const left = bound();
              for (const one of left) {
                kill(one.pid);
              }
              return left;
            }),
          (left) => left.length === 0,
        ),
      ),
    ),
  );
  yield* fs.makeDirectory(join(dir, "config"), { recursive: true });
  yield* fs.writeFileString(join(dir, ".bunfig.toml"), testBunfig);
  yield* installFakeSkills(dir);
  const binary = yield* Config.option(Config.String("COLLIE_TEST_BINARY"));
  const command = Option.isSome(binary)
    ? [binary.value]
    : [Bun.argv[0] ?? "bun", join(root, "src/main.ts")];
  const env = {
    COLLIE_ROOT: root,
    COLLIE_USER_DIR: join(dir, "config"),
    COLLIE_STATE_DIR: state,
    HOME: dir,
    PWD: root,
    ...suite,
  };
  return { dir, state, command, env, bound };
});

const cli = Effect.fn("test.cli")(function* (
  args: Array<string>,
  extraEnv: Record<string, string> = {},
  existing?: Effect.Success<ReturnType<typeof cliHome>>,
) {
  const home = existing ?? (yield* cliHome());
  const proc = Bun.spawn([...home.command, ...args], {
    cwd: root,
    env: { ...home.env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = yield* Effect.promise(() =>
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
  );
  return { stdout, stderr, exit };
});

const parseEnvelope = Schema.decodeUnknownEffect(CliEnvelope);
const decodeRemembered = flow(
  Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Array(VerifySpecSchema))),
  Result.getOrThrow,
);

const ShownModule = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      workflow: Schema.Struct({
        layer: Schema.String,
        path: Schema.String,
        broken: Schema.NullOr(Schema.String),
        inputs: Schema.Array(
          Schema.Struct({ name: Schema.String, strategy: Schema.NullOr(Schema.String) }),
        ),
        options: Schema.Array(Schema.Struct({ name: Schema.String, meaning: Schema.String })),
        success: Schema.Struct({ schema: Schema.NullOr(Schema.Json) }),
        error: Schema.Struct({ schema: Schema.NullOr(Schema.Json) }),
      }),
    }),
  }),
);

const WorkflowRows = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      workflows: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          inputs: Schema.Array(Schema.Struct({ name: Schema.String })),
        }),
      ),
    }),
  }),
);

test("public JSON discovery has one typed envelope", () =>
  runEffect(
    Effect.gen(function* () {
      const listed = yield* cli(["--json", "workflow", "list"]);
      expect(listed.exit).toBe(0);
      expect(listed.stderr).toBe("");
      expect(yield* parseEnvelope(listed.stdout)).toMatchObject({
        ok: true,
        data: { workflows: expect.any(Array) },
      });

      const missing = yield* cli(["--json", "workflow", "show", "__missing__"]);
      expect(missing.exit).toBe(1);
      expect(missing.stderr).toBe("");
      expect(yield* parseEnvelope(missing.stdout)).toMatchObject({
        ok: false,
        error: { code: "workflow_not_found", details: {} },
      });
    }),
  ));

test("persona discovery uses the same command boundary", () =>
  runEffect(
    Effect.gen(function* () {
      const result = yield* cli(["--json", "persona", "list"]);
      expect(result.exit).toBe(0);
      expect(yield* parseEnvelope(result.stdout)).toMatchObject({
        ok: true,
        data: { personas: expect.any(Array) },
      });
    }),
  ));

test("invalid input is one envelope on stdout, its reason on stderr, and exit 2", () =>
  runEffect(
    Effect.gen(function* () {
      const missing = yield* cli(["--json", "workflow", "show"]);

      expect(yield* parseEnvelope(missing.stdout)).toEqual({
        ok: false,
        error: {
          code: "invalid_input",
          message: "Missing required argument: workflow",
          details: {},
        },
      });
      expect(missing.stdout).not.toContain("USAGE");
      expect(missing.exit).toBe(2);
      expect(missing.stderr).toContain("Missing required argument");

      const unknownFlag = yield* cli(["--json", "workflow", "list", "--nope"]);
      expect(yield* parseEnvelope(unknownFlag.stdout)).toMatchObject({
        ok: false,
        error: { code: "invalid_input" },
      });
      expect(unknownFlag.exit).toBe(2);

      const help = yield* cli(["--help"]);
      expect(help.exit).toBe(0);
      expect(help.stdout).toContain("USAGE");
    }),
  ));

test("a hold takes no time to lift at, and a release no reason, which nothing would read", () =>
  runEffect(
    Effect.gen(function* () {
      const released = yield* cli(["--json", "run", "release", "r1", "--reason", "lunch"]);
      expect(yield* parseEnvelope(released.stdout)).toMatchObject({
        ok: false,
        error: { message: "Unrecognized flag: --reason in command collie run release" },
      });
      const timed = yield* cli(["--json", "run", "hold", "r1", "--until", "14:00"]);
      expect(yield* parseEnvelope(timed.stdout)).toMatchObject({
        ok: false,
        error: {
          code: "invalid_input",
          message: "Unrecognized flag: --until in command collie run hold",
        },
      });
      expect(timed.exit).toBe(2);
    }),
  ));

test("an answer names its question with --decision, not a flag nothing reads", () =>
  runEffect(
    Effect.gen(function* () {
      const expecting = yield* cli([
        "--json",
        "run",
        "answer",
        "r1",
        "yes",
        "--expect-choice",
        "c1",
      ]);
      expect(yield* parseEnvelope(expecting.stdout)).toMatchObject({
        ok: false,
        error: {
          code: "invalid_input",
          message: "Unrecognized flag: --expect-choice in command collie run answer",
        },
      });
      expect(expecting.exit).toBe(2);
    }),
  ));

test("a workflow is forked by importing it, so fork takes no Markdown merge flags", () =>
  runEffect(
    Effect.gen(function* () {
      for (const flag of ["--mode", "--step"]) {
        const given = yield* cli(["--json", "workflow", "fork", "implement", flag, "copy"]);
        expect(yield* parseEnvelope(given.stdout)).toMatchObject({
          ok: false,
          error: { message: `Unrecognized flag: ${flag} in command collie workflow fork` },
        });
      }
    }),
  ));

test("a command group named with no subcommand is invalid input, not success", () =>
  runEffect(
    Effect.gen(function* () {
      // WARNING: Effect's CLI raises the same ShowHelp for --help with no parse errors; only whether help was asked tells them apart.
      for (const argv of [["--json", "run"], ["--json", "workflow"], ["--json"]]) {
        const stopped = yield* cli(argv);
        expect(yield* parseEnvelope(stopped.stdout)).toMatchObject({
          ok: false,
          error: { code: "invalid_input" },
        });
        expect(stopped.exit).toBe(2);
        expect(pipe_(stopped.stdout, Str.startsWith("{"))).toBe(true);
        expect(Str.split(Str.trimEnd(stopped.stdout), "\n")).toHaveLength(1);
      }
    }),
  ));

test("discovery ignores a workspace id Herdr 1 left in the environment", () =>
  runEffect(
    Effect.gen(function* () {
      const stale = { HERDR_WORKSPACE_ID: "gone" };
      const listed = yield* cli(["--json", "workflow", "list"], stale);
      expect(yield* parseEnvelope(listed.stdout)).toMatchObject({ ok: true });
      expect(listed.exit).toBe(0);

      const personas = yield* cli(["--json", "persona", "list"], stale);
      expect(yield* parseEnvelope(personas.stdout)).toMatchObject({ ok: true });

      const named = yield* cli(["--json", "--workspace", "gone", "workflow", "list"], stale);
      expect(yield* parseEnvelope(named.stdout)).toMatchObject({
        ok: false,
        error: { code: "workspace_not_found" },
      });
      expect(named.exit).toBe(1);
    }),
  ));

test("plan takes a goal and no ticket, and architecture needs a goal", () =>
  runEffect(
    Effect.gen(function* () {
      const inputsOf = (stdout: string) =>
        Arr.map(
          flow(Schema.decodeResult(ShownModule), Result.getOrThrow)(stdout).data.workflow.inputs,
          (one) => [one.name, one.strategy],
        );
      expect(inputsOf((yield* cli(["--json", "workflow", "show", "plan"])).stdout)).toEqual([
        ["goal", "goal"],
        ["then", "reach"],
        ["onto", "target-branch"],
      ]);
      expect(inputsOf((yield* cli(["--json", "workflow", "show", "architecture"])).stdout)).toEqual(
        [["goal", "goal"]],
      );

      const ticket = yield* cli([
        "--json",
        "run",
        "start",
        "plan",
        "--input",
        "goal=one registry",
        "--input",
        "then=",
        "--input",
        "onto=",
        "--input",
        "ticket=ENG-1",
      ]);
      expect(yield* parseEnvelope(ticket.stdout)).toMatchObject({
        ok: false,
        error: {
          code: "invalid_input",
          message: expect.stringContaining('"ticket" is not an input'),
        },
      });

      const bare = yield* cli(["--json", "run", "start", "architecture"]);
      expect(yield* parseEnvelope(bare.stdout)).toMatchObject({
        ok: false,
        error: { code: "needs_input", details: { inputs: [{ name: "goal" }] } },
      });
    }),
  ));

const projectsTree = Effect.fn("test.projectsTree")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-projects-" });
  for (const checkout of ["app/.git", "group/lib/.git"]) {
    yield* fs.makeDirectory(join(dir, "root", checkout), { recursive: true });
  }
  yield* fs.makeDirectory(join(dir, "elsewhere"), { recursive: true });
  return { root: join(dir, "root"), elsewhere: join(dir, "elsewhere"), dir };
});

test("a start outside any checkout names one, or is refused with the checkouts to choose from", () =>
  runEffect(
    Effect.gen(function* () {
      const tree = yield* projectsTree();
      const refused = yield* cli(
        [
          "--json",
          "run",
          "start",
          "review",
          "--input",
          "target=worktree",
          "--input",
          "plan=",
          "--input",
          "proves=",
        ],
        { COLLIE_CWD: tree.elsewhere, GITTE_CWD: tree.root },
      );
      const envelope = yield* parseEnvelope(refused.stdout);
      expect(envelope).toMatchObject({
        ok: false,
        error: {
          code: "needs_input",
          message: expect.stringContaining("workspace="),
          details: {
            inputs: [
              {
                name: "workspace",
                facts: [join(tree.root, "app"), join(tree.root, "group/lib"), "projects-root"],
              },
            ],
          },
        },
      });
    }),
  ));

test("an agent's start names every Input, an optional one as empty, and is told what each means", () =>
  runEffect(
    Effect.gen(function* () {
      const bare = yield* cli(["--json", "run", "start", "review", "--input", "target=worktree"]);
      const envelope = yield* parseEnvelope(bare.stdout);
      expect(envelope).toMatchObject({
        ok: false,
        error: { code: "needs_input", message: expect.stringContaining('""') },
      });
      const missing = yield* Schema.decodeUnknownEffect(
        Schema.Array(Schema.Struct({ name: Schema.String, meaning: Schema.String })),
      )(envelope.error?.details["inputs"]).pipe(Effect.orDie);
      expect(Arr.map(missing, (one) => one.name)).toEqual(["plan", "proves"]);
      for (const one of missing) {
        expect(one.meaning).not.toBe("");
      }

      const release = yield* cli(["--json", "run", "start", "release", "--input", "mr=!1"]);
      const releaseMissing = (yield* parseEnvelope(release.stdout)).error?.details["inputs"];
      expect(releaseMissing).toEqual([expect.objectContaining({ name: "ship" })]);

      const plan = yield* cli(["--json", "run", "start", "plan", "--input", "goal=one registry"]);
      expect(yield* parseEnvelope(plan.stdout)).toMatchObject({
        ok: false,
        error: { code: "needs_input", details: { inputs: [{ name: "then" }, { name: "onto" }] } },
      });
    }),
  ));

test("a missing diff target is told the target inference would pick in the checkout", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: "collie-bin-" });
      const checkout = join(bin, "project");
      yield* fs.makeDirectory(checkout);
      yield* exec(["git", "init", "-q", "-b", "main"], { cwd: checkout });
      yield* exec(
        [
          "git",
          "-c",
          "user.email=t@example.test",
          "-c",
          "user.name=t",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "init",
        ],
        { cwd: checkout },
      );
      yield* exec(["git", "remote", "add", "origin", "git@gitlab.example.com:group/app.git"], {
        cwd: checkout,
      });
      const fake = yield* FakeBin.make(join(bin, "fake"));
      const gitlab = yield* forgeOnPath(fake, "gitlab", {
        installed: true,
        loggedIn: ["gitlab.example.com"],
        login: "me",
        mrs: [
          {
            project: "gitlab.example.com/group/app",
            iid: "42",
            state: "open",
            title: "t",
            sourceBranch: "main",
          },
        ],
      });
      const COLLIE_FORGE_API = yield* serveForges(gitlab);
      yield* fake.restore();
      const bare = yield* cli(
        ["--json", "run", "start", "review", "--input", "plan=", "--input", "proves="],
        { PATH: `${fake.dir}:/usr/bin:/bin`, COLLIE_CWD: checkout, COLLIE_FORGE_API },
      );
      expect(yield* parseEnvelope(bare.stdout)).toMatchObject({
        ok: false,
        error: {
          code: "needs_input",
          details: { inputs: [{ name: "target", facts: [expect.stringContaining("!42")] }] },
        },
      });
    }),
  ));

test("a missing diff target is told what inference would pick in the checkout named, not the shell's", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tree = yield* projectsTree();
      const named = join(tree.dir, "named");
      yield* fs.makeDirectory(named, { recursive: true });
      const git = (...args: Array<string>) =>
        exec(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: named });
      yield* git("init", "-q", "-b", "main");
      yield* git("commit", "-q", "--allow-empty", "-m", "base");
      yield* git("checkout", "-q", "-b", "topic");
      yield* git("commit", "-q", "--allow-empty", "-m", "work");
      const bin = join(tree.dir, "bin");
      yield* fs.makeDirectory(bin, { recursive: true });
      yield* fs.writeFileString(join(bin, "glab"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

      const refused = yield* cli(
        [
          "--json",
          "run",
          "start",
          "review",
          "--input",
          `workspace=${named}`,
          "--input",
          "plan=",
          "--input",
          "proves=",
        ],
        { COLLIE_CWD: tree.elsewhere, PATH: `${bin}:/usr/bin:/bin` },
      );
      expect(yield* parseEnvelope(refused.stdout)).toMatchObject({
        ok: false,
        error: {
          code: "needs_input",
          details: {
            inputs: [{ name: "target", facts: [expect.stringContaining("main...topic")] }],
          },
        },
      });
    }),
  ));

const documentedStarts = Effect.fn("test.documentedStarts")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const lines: Array<string> = [];
  for (const file of ["README.md", "docs/cli.md"]) {
    const text = yield* fs.readFileString(join(root, file));
    for (const line of Str.split(text, "\n")) {
      const trimmed = Str.trim(line);
      if (!pipe_(trimmed, Str.startsWith("collie run start "))) {
        continue;
      }
      if (/[<…]|\\$/.test(trimmed)) {
        continue;
      }
      lines.push(trimmed);
    }
  }
  return lines;
});

const words = (line: string) =>
  Arr.map([...pipe_(line, Str.matchAll(/(?:[^\s"]+|"[^"]*")+/g))], ([word]) =>
    pipe_(word, Str.replaceAll('"', "")),
  );

test("every documented start, run inside a checkout, is admitted as written", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tree = yield* projectsTree();
      const checkout = join(tree.root, "app");
      yield* fs.makeDirectory(join(checkout, ".collie"), { recursive: true });
      yield* fs.writeFileString(
        join(checkout, ".collie/verify.json"),
        `[{"name":"unit","executable":"true","argv":[],"cwd":"worktree"}]`,
      );
      for (const args of [
        ["init", "-q", "-b", "main"],
        ["remote", "add", "origin", "git@gitlab.example.com:team/project.git"],
        [
          "-c",
          "user.email=t@example.com",
          "-c",
          "user.name=t",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "first",
        ],
        ["remote", "add", "upstream", "git@gitlab.example.com:group/app.git"],
      ]) {
        yield* exec(["git", ...args], { cwd: checkout });
      }
      const bin = join(tree.dir, "bin");
      yield* fs.makeDirectory(bin, { recursive: true });
      yield* fs.writeFileString(join(bin, "glab"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
      const home = yield* cliHome();
      const starts = yield* documentedStarts();
      expect(starts.length).toBeGreaterThan(2);
      for (const line of starts) {
        const started = yield* cli(
          ["--json", ...words(line).slice(1)],
          {
            COLLIE_CWD: checkout,
            GITTE_CWD: tree.root,
            GITLAB_USER_LOGIN: "tester",
            PATH: `${bin}:/usr/bin:/bin`,
          },
          home,
        );
        const envelope = yield* parseEnvelope(started.stdout);
        expect({ line, ok: envelope.ok, error: envelope.error?.message }).toEqual({
          line,
          ok: true,
          error: undefined,
        });
      }
    }),
  ));

test("the names the host settles are published beside the ones a module declares", () =>
  runEffect(
    Effect.gen(function* () {
      const implement = yield* cli(["--json", "workflow", "show", "implement"]);
      const described = (yield* Schema.decodeEffect(ShownModule)(implement.stdout).pipe(
        Effect.orDie,
      )).data.workflow;
      expect(Arr.map(described.inputs, (one) => one.name)).not.toContain("branch");
      expect(Arr.map(described.options, (one) => one.name)).toEqual([
        "branch",
        "task",
        "workspace",
        "repo",
        "change",
        "stacked",
        "outcome",
        "risks",
        "previous",
        "harness",
        "model",
        "effort",
        "domain",
      ]);

      const human = yield* cli(["workflow", "show", "implement"]);
      expect(human.stdout).toContain("branch:");
      expect(human.stdout).toContain("--input branch=");

      const listed = yield* cli(["--json", "workflow", "list"]);
      const workflows = (yield* Schema.decodeEffect(WorkflowRows)(listed.stdout).pipe(Effect.orDie))
        .data.workflows;
      const row = Option.getOrUndefined(Arr.findFirst(workflows, (w) => w.id === "implement"))!;
      expect(Arr.map(row.inputs, (input) => input.name)).not.toContain("branch");
    }),
  ));

test("an agent saves a workflow, checks it and finds it, with nothing to register by hand", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "collie-authoring-" });
      const scratch = { COLLIE_CWD: cwd };
      const saved = join(cwd, ".collie", "workflows");
      yield* offlineToolchain(saved, TOOLCHAIN);

      const made = yield* cli(
        ["--json", "workflow", "create", "tally", "--layer", "project"],
        scratch,
      );
      expect(made.exit).toBe(0);
      expect(yield* parseEnvelope(made.stdout)).toMatchObject({
        ok: true,
        data: { path: join(saved, "tally.workflow.ts"), toolchain: null },
      });
      for (const name of ["package.json", "tsconfig.json", "collie.d.ts"]) {
        expect(yield* fs.exists(join(saved, name))).toBe(true);
      }

      const listed = yield* cli(["workflow", "list"], scratch);
      expect(listed.stdout).toContain("tally\tproject");

      const checked = yield* cli(["workflow", "check", "tally"], scratch);
      expect(checked.exit).toBe(0);
      expect(checked.stdout).toContain("tally\tproject\tok");
      expect(checked.stdout).not.toContain("not typechecked");

      // WARNING: Never overwrite a file already there: it is the one the human edited.
      const before = yield* fs.readFileString(join(saved, "tally.workflow.ts"));
      const again = yield* cli(
        ["--json", "workflow", "create", "tally", "--layer", "project"],
        scratch,
      );
      expect(again.exit).not.toBe(0);
      expect(yield* parseEnvelope(again.stdout)).toMatchObject({
        ok: false,
        error: { code: "target_exists" },
      });
      expect(yield* fs.readFileString(join(saved, "tally.workflow.ts"))).toBe(before);
    }),
  ));

test("a host started just before a CLI's directory is removed has ended first, and leaves nothing behind", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* Effect.scoped(
        Effect.gen(function* () {
          const made = yield* cliHome();
          Bun.spawn([...made.command, "host", "--dir", made.state], {
            cwd: root,
            env: made.env,
            stdout: "ignore",
            stderr: "ignore",
          });
          return made;
        }),
      );
      expect(home.bound()).toEqual([]);
      expect(yield* fs.exists(home.dir)).toBe(false);
    }),
  ));

test("forking a module writes a file that imports what it keeps, and the merge flags are a migration", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "collie-forking-" });
      const scratch = { COLLIE_CWD: cwd };

      const forked = yield* cli(
        ["--json", "workflow", "fork", "implement", "--layer", "project", "--name", "ours"],
        scratch,
      );
      expect(forked.exit).toBe(0);
      const path = join(cwd, ".collie", "workflows", "ours.workflow.ts");
      expect(yield* parseEnvelope(forked.stdout)).toMatchObject({ ok: true, data: { path } });
      const text = yield* fs.readFileString(path);
      expect(text).toContain("workflows/implement.workflow.ts");
      expect(text).toContain("...original");
      expect(text).toContain('id: "ours"');
      expect(text).not.toContain("title:");

      const shown = yield* cli(["--json", "workflow", "show", "ours"], scratch);
      const described = (yield* Schema.decodeEffect(ShownModule)(shown.stdout).pipe(Effect.orDie))
        .data.workflow;
      expect(described.layer).toBe("project");
      expect(Arr.map(described.inputs, (one) => one.name)).toEqual([
        "plan",
        "findings",
        "recovery",
        "onto",
        "then",
      ]);

      const merged = yield* cli(
        [
          "--json",
          "workflow",
          "fork",
          "implement",
          "--layer",
          "project",
          "--name",
          "theirs",
          "--mode",
          "extends",
        ],
        scratch,
      );
      expect(yield* parseEnvelope(merged.stdout)).toMatchObject({
        ok: false,
        error: { code: "invalid_input", message: expect.stringContaining("--mode") },
      });
      expect(yield* fs.exists(join(cwd, ".collie", "workflows", "theirs.workflow.ts"))).toBe(false);
    }),
  ));

test("upgrade is a command of its own, and says what it would do", () =>
  runEffect(
    Effect.gen(function* () {
      const help = yield* cli(["upgrade", "--help"]);
      expect(help.exit).toBe(0);
      expect(help.stdout).toContain("Update this installation");
      const root = yield* cli(["--help"]);
      expect(root.stdout).toContain("upgrade");
    }),
  ));

test("the version the CLI reports is the one package.json declares", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const manifest = yield* fs.readFileString(join(root, "package.json"));
      const declared = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
      )(manifest);

      const shown = yield* cli(["--version"]);

      expect(Str.trim(shown.stdout)).toContain(declared.version);
    }),
  ));

test("intent defaults round trip, and a Run's Intent is amended through the envelope", () =>
  hosted("collie-intent-", ({ world }) =>
    Effect.gen(function* () {
      const shared = {
        COLLIE_ROOT: world.install,
        COLLIE_STATE_DIR: world.state,
        COLLIE_USER_DIR: world.config,
      };

      const added = yield* cli(
        ["--json", "run", "intent", "defaults", "add-constraint", "no new dependencies"],
        shared,
      );
      expect(added.exit).toBe(0);
      expect(yield* parseEnvelope(added.stdout)).toMatchObject({ ok: true });
      const shown = yield* cli(["--json", "run", "intent", "defaults", "show"], shared);
      expect(shown.stdout).toContain("no new dependencies");

      const bogus = yield* cli(
        ["--json", "run", "intent", "defaults", "set-authority", "invented=true"],
        shared,
      );
      expect(bogus.exit).toBe(2);
      expect(yield* parseEnvelope(bogus.stdout)).toMatchObject({
        ok: false,
        error: { code: "invalid_input" },
      });

      const run = yield* settledRun(world, "hello");
      yield* writeIntent(run.dir, seedIntent(run.id, { goal: "ship it" }));

      const amended = yield* cli(
        [
          "--json",
          "run",
          "intent",
          "add-constraint",
          run.id,
          "preserve the public --json envelope",
          "--severity",
          "block",
        ],
        shared,
      );
      expect(yield* parseEnvelope(amended.stdout)).toMatchObject({
        ok: true,
        data: { runId: run.id, version: 2 },
      });

      const intent = yield* readIntent(run.dir);
      expect(intent?.version).toBe(2);
      expect(
        Option.getOrUndefined(
          Option.map(Option.fromNullishOr(intent), (present) =>
            Arr.map(present.constraints, (constraint) => constraint.text),
          ),
        ),
      ).toEqual(["preserve the public --json envelope"]);
    }).pipe(Effect.provide(recordsAt(world.state))),
  ));

test("run metrics reports what a Run produced, and says so when it has produced nothing", () =>
  hosted("collie-metrics-", ({ world }) =>
    Effect.gen(function* () {
      const env = { COLLIE_STATE_DIR: world.state };
      const run = yield* settledRun(world, "hello", { outcome: "bug" });

      const empty = yield* cli(["--json", "run", "metrics", run.id], env);
      expect(empty.exit).toBe(0);
      const bare = yield* parseEnvelope(empty.stdout);
      expect(bare.ok).toBe(true);
      // WARNING: the envelope decoded `ok: true` above, and `run metrics` puts exactly these fields in `data` — asserted immediately below, so a shape that changed fails here rather than passing silently.
      const data = bare.data as {
        metrics: { timeToFirstEvidence: number | null };
        outcome: string;
      };
      expect(data.metrics.timeToFirstEvidence).toBeNull();
      expect(data.outcome).toBe("bug");

      yield* appendMetric(evidenceDir(world.state, run.id), {
        at: "2026-09-01T10:00:00Z",
        kind: "verification",
        subject: "v1",
        value: 1,
        note: "pass",
      }).pipe(Effect.provide(recordsAt(world.state)));

      const shown = yield* cli(["run", "metrics", run.id], env);
      expect(shown.exit).toBe(0);
      expect(shown.stdout).toContain("time to first evidence: 0s");
      expect(shown.stdout).toContain("1 pass, 0 fail, 0 unstable (1 by collie)");
      expect(shown.stdout).toContain("rework: 0");
    }),
  ));

test("run metrics shows a token category the harness never reported as unavailable, not 0", () =>
  hosted("collie-usage-", ({ world }) =>
    Effect.gen(function* () {
      const env = { COLLIE_STATE_DIR: world.state };
      const run = yield* settledRun(world, "hello");
      yield* recordFrom(
        { dir: world.state },
        { run: run.id, agent: "build" },
        { harness: "codex", cwd: world.home, dir: join(world.home, "controls") },
        [
          {
            path: new URL("./fixtures/usage-ledger/codex-no-cache-write.jsonl", import.meta.url)
              .pathname,
            format: "codex",
            parent: null,
          },
        ],
      ).pipe(Effect.provide(recordsAt(world.state)));

      const shown = yield* cli(["--json", "run", "metrics", run.id], env);
      expect(shown.exit).toBe(0);
      const envelope = yield* parseEnvelope(shown.stdout);
      // WARNING: `run metrics` puts the Run's usage in `data`; the assertion below fails on any other shape.
      const data = envelope.data as {
        usage: { totals: { cacheCreation: number | null; cacheRead: number | null } };
      };
      expect(data.usage.totals).toMatchObject({ cacheCreation: null, cacheRead: 100 });
      const human = yield* cli(["run", "metrics", run.id], env);
      expect(human.stdout).toContain("cache creation unavailable");
    }),
  ));

test("run metrics compares two sets of recorded Runs by case, reading each Run's reviews, interventions and usage from its host", () =>
  hosted("collie-trial-", ({ world }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const env = { COLLIE_STATE_DIR: world.state };
      const recorded = (
        run: { readonly id: string; readonly dir: string },
        output: number,
        findings: ReadonlyArray<{ readonly severity: string; readonly title: string }>,
      ) =>
        Effect.gen(function* () {
          yield* appendUsage(evidenceDir(world.state, run.id), {
            what: "request",
            key: `${run.id}-m1`,
            at: "2026-11-18T10:00:00.000Z",
            agent: "build",
            session: "s1",
            parent: null,
            step: "build",
            harness: "claude",
            model: null,
            effort: null,
            head: null,
            input: 1,
            cacheRead: 2,
            cacheCreation: 3,
            output,
            reasoning: null,
          });
          const reviewed = join(world.state, `${run.id}-review.json`);
          const listed = Arr.map(
            findings,
            (one) => `{"severity":"${one.severity}","title":"${one.title}"}`,
          );
          yield* fs.writeFileString(
            reviewed,
            `{"verdict":"findings","findings":[${Arr.join(listed, ",")}]}`,
          );
          yield* recordLaunch({
            agent: `${run.id}-reviewer`,
            output: reviewed,
            reused: false,
            runId: run.id,
            operation: "review",
            role: "reviewer",
            workflow: "hello",
            harness: "claude",
          });
          yield* appendCard(run.dir, {
            id: `${run.id}-final`,
            run: run.id,
            kind: "final",
            at: "2026-11-18T11:00:00.000Z",
            step: "finish",
            iteration: 1,
            intent_version: 1,
            revision: { branch: null, head_sha: "h", fingerprint: "f", dirty: false },
            changes: { files: [], commits: [] },
            requested: { goal: null, constraints: [] },
            readiness: "claimed",
            verifications: [],
            claims: [],
            missing: [],
            inspect: [],
            links: {},
            drift: [],
            deliveries: [],
            narrative: null,
            aligned: "unverified",
            cross_run: "none",
            significance: "routine",
          });
        }).pipe(Effect.provide(recordsAt(world.state)));
      const first = yield* settledRun(world, "hello");
      const second = yield* settledRun(world, "hello");
      yield* recorded(first, 100, [{ severity: "major", title: "lost write" }]);
      yield* recorded(second, 40, []);
      yield* recordAudit(first.dir, {
        operation: "steer",
        request: "steer-1",
        origin: "cli-tty",
        result: Schema.Null,
        value: null,
      }).pipe(Effect.provide(recordsAt(world.state)));

      const shown = yield* cli(
        ["--json", "run", "metrics", "--compare", `${first.id}=x`, "--against", `${second.id}=x`],
        env,
      );
      expect(shown.exit).toBe(0);
      const envelope = yield* parseEnvelope(shown.stdout);
      // WARNING: `run metrics --compare` puts the comparison in `data`; the assertions below fail on any other shape.
      const data = envelope.data as Comparison;
      expect(Arr.map(data.cases, (one) => one.case)).toEqual(["x"]);
      expect(data.cases[0]!.compare.runs[0]).toMatchObject({
        runId: first.id,
        figures: {
          "total.output": 100,
          "startup.cacheRead": 2,
          defectsFound: 1,
          accepted: 0,
          interventions: 1,
        },
      });
      expect(data.cases[0]!.against.runs[0]!.figures).toMatchObject({
        defectsFound: 0,
        accepted: 1,
        interventions: 0,
        escapedDefects: null,
      });
      expect(data.sets.compare.perAcceptedChange).toBe("no accepted change");
      expect(data.sets.against.perAcceptedChange).toMatchObject({ "total.output": 40 });

      const human = yield* cli(
        ["run", "metrics", "--compare", first.id, "--against", second.id],
        env,
      );
      expect(human.exit).toBe(0);
      expect(human.stdout).toContain("per accepted change: no accepted change");
      expect(human.stdout).not.toContain("%");
    }),
  ));

test("run intent remember keeps a Run's checks for its repository, and overwrites only when told", () =>
  hosted("collie-remember-", ({ world }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const env = { COLLIE_STATE_DIR: world.state, COLLIE_USER_DIR: world.config };
      const worktree = join(world.home, "worktree");
      yield* fs.makeDirectory(worktree, { recursive: true });
      yield* exec(["git", "init", "-q"], { cwd: worktree });
      for (const cwd of [world.project, worktree]) {
        yield* exec(["git", "remote", "add", "origin", "git@example.test:team/app.git"], { cwd });
      }
      const run = yield* settledRun(world, "hello", { workspace: worktree });
      const client = yield* connect(world.state).pipe(Effect.orDie);
      expect((yield* client.run({ runId: run.id }).pipe(Effect.orDie))?.cwd).toBe(worktree);
      yield* writeIntent(run.dir, seedIntent(run.id, { goal: "ship it" }));

      const granted = yield* cli(
        ["--json", "run", "intent", "verification", run.id, "--name", "unit", "--", "true"],
        env,
      );
      expect(granted.exit).toBe(0);

      const remember = ["--json", "run", "intent", "remember", run.id];
      const first = yield* cli(remember, env);
      expect(first.exit).toBe(0);
      expect(yield* parseEnvelope(first.stdout)).toMatchObject({ ok: true });
      const file = join(world.config, "verify/example.test/team/app.json");
      expect(decodeRemembered(yield* fs.readFileString(file))).toEqual([
        { name: "unit", executable: "true", argv: [], cwd: "worktree" },
      ]);

      yield* fs.remove(worktree, { recursive: true });
      const again = yield* cli(remember, env);
      expect(again.exit).not.toBe(0);
      expect(yield* parseEnvelope(again.stdout)).toMatchObject({ ok: false });

      const replaced = yield* cli([...remember, "--replace"], env);
      expect(replaced.exit).toBe(0);
    }).pipe(Effect.provide(recordsAt(world.state))),
  ));

test("run report counts every Run by where it ended, and refuses a --since that is not a date", () =>
  hosted("collie-report-", ({ world }) =>
    Effect.gen(function* () {
      const env = { COLLIE_STATE_DIR: world.state };
      yield* settledRun(world, "hello");

      const all = yield* cli(["--json", "run", "report"], env);
      expect(all.exit).toBe(0);
      const report = yield* parseEnvelope(all.stdout);
      expect(report.ok).toBe(true);
      // WARNING: the envelope decoded `ok: true` above, and `run report`'s `data` is the Report — these two fields are asserted immediately below.
      const data = report.data as { total: number; workflows: Array<{ total: number }> };
      expect(data.total).toBe(1);
      expect(data.workflows[0]!.total).toBe(1);

      const ran = yield* settledRun(world, "hello");
      yield* appendMetric(evidenceDir(world.state, ran.id), {
        at: "2026-09-30T10:00:00.000Z",
        kind: "context",
        subject: "hello-agent",
        value: 42_000,
        note: "",
      }).pipe(Effect.provide(recordsAt(world.state)));
      const measured = yield* cli(["--json", "run", "report"], env);
      // WARNING: `run report`'s `data` is the Report; only its peak context is read.
      const measures = (yield* parseEnvelope(measured.stdout)).data as {
        measures: {
          peakContext: Array<{ runId: string; tokens: number | null; agent: string | null }>;
        };
      };
      expect(measures.measures.peakContext).toContainEqual({
        runId: ran.id,
        tokens: 42_000,
        agent: "hello-agent",
      });
      const text = yield* cli(["run", "report"], env);
      expect(text.stdout).toContain("peak context tokens: 1 of 2 Runs recorded");
      const asked = yield* callTool(readEnv({ ...process.env, ...env }), "collie_report", {});
      expect(asked).toBe(Str.trim(text.stdout));

      const later = yield* cli(["--json", "run", "report", "--since", "2999-01-01"], env);
      expect(later.exit).toBe(0);
      // WARNING: as above; only `total` is read.
      expect(((yield* parseEnvelope(later.stdout)).data as { total: number }).total).toBe(0);

      const bad = yield* cli(["--json", "run", "report", "--since", "nope"], env);
      expect(bad.exit).not.toBe(0);
      expect((yield* parseEnvelope(bad.stdout)).ok).toBe(false);
    }),
  ));

test("usage is each Subscription's reading in the standard envelope, and says why one is missing", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const claudeDir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-claude-" });
      const login = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        claudeAiOauth: { accessToken: "t", expiresAt: 1, subscriptionType: "max" },
      }).pipe(Effect.orDie);
      yield* fs.writeFileString(join(claudeDir, ".credentials.json"), login);
      const state = yield* fs.makeTempDirectoryScoped({ prefix: "collie-state-" });
      yield* Effect.addFinalizer(() => Effect.ignore(stopHost(state)));
      // WARNING: No PATH: this Machine has no Codex, and nothing here may reach a real endpoint.
      const env = { CLAUDE_CONFIG_DIR: claudeDir, COLLIE_STATE_DIR: state };

      const read = yield* cli(["--json", "usage"], env);
      expect(read.exit).toBe(0);
      expect(yield* parseEnvelope(read.stdout)).toMatchObject({
        ok: true,
        data: {
          readings: [
            {
              subscription: "claude",
              plan: "max",
              windows: [],
              source: "claude-usage",
              problem: "Claude Code's login expired; it refreshes when Claude Code next runs",
            },
            {
              subscription: "chatgpt",
              source: "codex-app-server",
              problem: "Codex is not installed on this Machine",
            },
            {
              subscription: "antigravity",
              source: "agy-usage",
              problem: "Antigravity is not installed on this Machine",
            },
          ],
        },
      });
      expect(yield* fs.readFileString(join(claudeDir, ".credentials.json"))).toBe(login);

      const human = yield* cli(["usage"], env);
      expect(human.exit).toBe(0);
      expect(Str.split(Str.trim(human.stdout), "\n")).toEqual([
        "claude  Claude Code's login expired; it refreshes when Claude Code next runs",
        "chatgpt Codex is not installed on this Machine",
        "antigravity Antigravity is not installed on this Machine",
      ]);
      const trail = yield* readAudit(join(state, "usage"));
      expect(Arr.map(trail, ({ operation, actor }) => [operation, actor.origin])).toEqual([
        ["usage", "cli"],
        ["usage", "cli"],
      ]);

      const door = yield* frontDoor(socketOf(state));
      yield* Effect.forEach(Array.from({ length: 230 }), () => door.usage(), {
        concurrency: "unbounded",
      });
      expect((yield* readAudit(join(state, "usage"))).length).toBe(200);
    }),
  ));

test("usage names where a Fallback would move a live agent's work", () =>
  proves(
    "collie-usage-fallbacks-",
    (world) =>
      Effect.gen(function* () {
        expect((yield* collie(world, ["settings", "set", "fallbacks", "codex"])).envelope.ok).toBe(
          true,
        );
        const herdr = { FAKE_HERDR_AGENT_STATUS: "working" };
        const started = yield* collie(
          world,
          [
            "run",
            "start",
            "agent",
            "--input",
            "target=worktree",
            "--input",
            `cwd=${world.project}`,
            "--input",
            "skip=false",
          ],
          herdr,
        );
        expect(started.envelope).toMatchObject({ ok: true });
        const read = yield* until(
          () => collie(world, ["usage"], herdr),
          (one) =>
            Option.exists(
              Schema.decodeUnknownOption(
                Schema.Struct({ fallbacks: Schema.Array(Schema.Unknown) }),
              )(one.envelope.data),
              (data) => data.fallbacks.length === 1,
            ),
        );
        expect(read.envelope.data).toMatchObject({
          fallbacks: [{ agent: expect.stringContaining("review"), next: "codex/default" }],
        });
      }),
    ["agent.workflow.ts", "notes.md"],
  ));
