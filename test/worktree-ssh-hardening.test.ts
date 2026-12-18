import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Result } from "effect";
import { BunServices } from "@effect/platform-bun";
import { branchFor, checkoutFor, pinnedCheckout } from "../src/worktree";
import { Herdr } from "../src/herdr";
import { shell } from "../src/mr";
import type { Runner } from "../src/mr";
import { muxArgv } from "../src/ssh-argv";
import { machineConnect } from "../desktop/src/bun/machine";
import { addMachineHandler, addToCore } from "../desktop/src/bun/onboarding";
import { ActionFailed } from "../desktop/src/shared/flock";
import { FakeBin } from "./support/bin";
import { runOnPath } from "./support/forge";
import { Rig } from "./support/recorder";

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

const recordingRunner = (
  calls: Array<{ readonly cmd: string; readonly args: ReadonlyArray<string> }>,
  respond: (
    cmd: string,
    args: ReadonlyArray<string>,
  ) => { code: number; stdout: string; stderr: string },
) =>
  ((cmd, args) =>
    Effect.sync(() => {
      calls.push({ cmd, args: [...args] });
      return respond(cmd, args);
    })) satisfies Runner<never>;

const forbiddenGitAction = (args: ReadonlyArray<string>) =>
  args[0] === "fetch" || args[0] === "branch" || (args[0] === "worktree" && args[1] === "add");

test("branchFor rejects verbatim branches with leading dash, dot segments, whitespace/control chars, or invalid ref format before git fetch/branch/worktree add", () =>
  runOnPath(
    Effect.gen(function* () {
      const invalidCases = [
        { branch: "--upload-pack=sh", checkRefCode: 0 },
        { branch: "-flag", checkRefCode: 0 },
        { branch: "feat/../escape", checkRefCode: 0 },
        { branch: "..", checkRefCode: 0 },
        { branch: "feat/./branch", checkRefCode: 0 },
        { branch: "feat branch", checkRefCode: 0 },
        { branch: "feat\nbranch", checkRefCode: 0 },
        { branch: "feat\u0000branch", checkRefCode: 0 },
        { branch: "feat\u009bbranch", checkRefCode: 0 },
        { branch: "feat~invalid", checkRefCode: 1 },
      ];

      for (const { branch, checkRefCode } of invalidCases) {
        const calls: Array<{ readonly cmd: string; readonly args: ReadonlyArray<string> }> = [];
        const fakeRun = recordingRunner(calls, (_cmd, args) => {
          if (args[0] === "check-ref-format") {
            return { code: checkRefCode, stdout: "", stderr: checkRefCode === 0 ? "" : "bad ref" };
          }
          if (args[0] === "rev-parse") {
            return { code: 1, stdout: "", stderr: "" };
          }
          return { code: 0, stdout: "", stderr: "" };
        });

        const explicitPlan = yield* branchFor({
          cwd: "/repo",
          name: "run-1",
          inputs: {},
          explicit: branch,
          run: fakeRun,
        });
        expect(explicitPlan.refused, `explicit ${branch}`).not.toBeNull();
        expect(
          Arr.filter(calls, (call) => forbiddenGitAction(call.args)),
          `explicit ${branch} must not run fetch/branch/worktree add`,
        ).toEqual([]);

        calls.length = 0;
        const reviewedPlan = yield* branchFor({
          cwd: "/repo",
          name: "run-2",
          inputs: {},
          taskBranch: branch,
          run: fakeRun,
        });
        expect(reviewedPlan.refused, `taskBranch ${branch}`).not.toBeNull();
        expect(
          Arr.filter(calls, (call) => forbiddenGitAction(call.args)),
          `taskBranch ${branch} must not run fetch/branch/worktree add`,
        ).toEqual([]);
      }
    }),
  ));

test("branchFor fetches reviewed branches using full refspecs and -- separator", () =>
  runOnPath(
    Effect.gen(function* () {
      const calls: Array<{ readonly cmd: string; readonly args: ReadonlyArray<string> }> = [];
      let fetched = false;
      const fakeRun = recordingRunner(calls, (_cmd, args) => {
        if (args[0] === "check-ref-format") {
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "fetch") {
          fetched = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "rev-parse" && args[2] === "origin/feat/valid") {
          return fetched
            ? { code: 0, stdout: "deadbeef\n", stderr: "" }
            : { code: 1, stdout: "", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "" };
      });

      const plan = yield* branchFor({
        cwd: "/repo",
        name: "run-fetch",
        inputs: {},
        taskBranch: "feat/valid",
        run: fakeRun,
      });
      expect(plan.refused).toBeNull();
      expect(plan.branch).toBe("feat/valid");
      expect(plan.base).toBe("origin/feat/valid");
      expect(Arr.filter(calls, (call) => call.args[0] === "fetch")).toEqual([
        {
          cmd: "git",
          args: ["fetch", "--", "origin", "+refs/heads/feat/valid:refs/remotes/origin/feat/valid"],
        },
      ]);
    }),
  ));

test("branchFor force-updates stale origin/<blocker> when a stacked blocker was force-pushed", () =>
  runOnPath(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-stacked-force-push-" });
        const origin = `${dir}/origin.git`;
        const pusher = `${dir}/pusher`;
        const local = `${dir}/local`;
        const gitEnv = {
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        };
        const git = (cwd: string, args: Array<string>) =>
          Effect.gen(function* () {
            const ran = yield* shell("git", args, cwd, gitEnv);
            expect(ran.code, `git ${Arr.join(args, " ")}: ${ran.stderr ?? ""}`).toBe(0);
            return Str.trim(ran.stdout);
          });

        yield* fs.makeDirectory(origin, { recursive: true });
        yield* git(origin, ["init", "--bare", "--initial-branch=master"]);

        yield* git(dir, ["clone", origin, pusher]);
        yield* fs.writeFileString(`${pusher}/file.txt`, "base\n");
        yield* git(pusher, ["add", "file.txt"]);
        yield* git(pusher, ["commit", "-m", "base"]);
        yield* git(pusher, ["push", "-u", "origin", "master"]);

        yield* git(pusher, ["checkout", "-b", "feat/task--blocker"]);
        yield* fs.writeFileString(`${pusher}/file.txt`, "first\n");
        yield* git(pusher, ["add", "file.txt"]);
        yield* git(pusher, ["commit", "-m", "first blocker commit"]);
        const firstSha = yield* git(pusher, ["rev-parse", "HEAD"]);
        yield* git(pusher, ["push", "-u", "origin", "feat/task--blocker"]);

        yield* git(dir, ["clone", origin, local]);
        expect(yield* git(local, ["rev-parse", "origin/feat/task--blocker"])).toBe(firstSha);

        yield* fs.writeFileString(`${pusher}/file.txt`, "rewritten\n");
        yield* git(pusher, ["add", "file.txt"]);
        yield* git(pusher, ["commit", "--amend", "-m", "rewritten blocker commit"]);
        const rewrittenSha = yield* git(pusher, ["rev-parse", "HEAD"]);
        expect(rewrittenSha).not.toBe(firstSha);
        yield* git(pusher, ["push", "--force", "origin", "feat/task--blocker"]);

        const plan = yield* branchFor({
          cwd: local,
          name: "run-stacked",
          inputs: {},
          explicit: "feat/task",
          change: "child",
          stackedOn: "blocker",
        });
        expect(plan.refused).toBeNull();
        expect(plan.base).toBe("origin/feat/task--blocker");
        expect(yield* git(local, ["rev-parse", "origin/feat/task--blocker"])).toBe(rewrittenSha);
      }),
    ),
  ));

test("checkoutFor uses -- separators for git branch and git worktree add and rejects paths escaping opts.worktrees", () =>
  runOnPath(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const rig = yield* Rig.make();
      yield* rig.startCore();
      const bin = yield* FakeBin.make(`${rig.root}/bin`);
      return yield* Effect.gen(function* () {
        const log = `${rig.root}/git.log`;
        const repo = `${rig.root}/repo`;
        yield* fs.makeDirectory(repo, { recursive: true });

        const writeGit = (porcelainRepo: string) =>
          bin.add(
            "git",
            `printf '%s\\n' "$*" >> "${log}"
case "$*" in
  "worktree list --porcelain") printf 'worktree %s\\nbranch refs/heads/master\\n' "${porcelainRepo}" ;;
  "check-ref-format"*) exit 0 ;;
  "rev-parse --verify --quiet refs/heads/feat/valid") exit 1 ;;
  "rev-parse --verify origin/feat/valid") exit 1 ;;
  "rev-parse --verify origin/master") echo "abc1234" ;;
  "rev-parse --verify --quiet origin/master^{commit}") echo "abc1234" ;;
  "symbolic-ref --short refs/remotes/origin/HEAD") echo "origin/master" ;;
  "ls-remote"*) exit 2 ;;
  "remote get-url origin") echo "git@gitlab.example.com:team/repo.git" ;;
  "branch"*) exit 0 ;;
  "worktree add"*)
    for a in "$@"; do
      case "$a" in
        /*) mkdir -p "$a" && printf 'gitdir: %s/.gitdir\\n' "$a" > "$a/.git"; break ;;
      esac
    done
    ;;
  *) exit 0 ;;
esac`,
          );

        yield* writeGit(repo);
        const ok = yield* checkoutFor(new Herdr(rig.pluginEnv()), {
          cwd: repo,
          name: "run-valid",
          workflow: "implement",
          checkout: "branch",
          inputs: {},
          explicit: "feat/valid",
          stateDir: rig.stateDir,
        });
        expect(ok.refused).toBeNull();
        const lines = Arr.filter(
          Str.split(yield* fs.readFileString(log), "\n"),
          (line) => line !== "",
        );
        expect(lines).toContain("branch -- feat/valid abc1234");
        expect(lines).toContain(`worktree add -- ${ok.cwd} feat/valid`);

        yield* fs.writeFileString(log, "");
        yield* writeGit("..");
        const escaped = yield* checkoutFor(new Herdr(rig.pluginEnv()), {
          cwd: repo,
          name: "run-escape",
          workflow: "implement",
          checkout: "branch",
          inputs: {},
          explicit: "feat/valid",
          stateDir: rig.stateDir,
        });
        expect(escaped.refused).not.toBeNull();
        const escapedLines = Arr.filter(
          Str.split(yield* fs.readFileString(log), "\n"),
          (line) => line !== "",
        );
        expect(Arr.filter(escapedLines, (line) => Str.startsWith("worktree add")(line))).toEqual(
          [],
        );

        const pinCalls: Array<{ readonly cmd: string; readonly args: ReadonlyArray<string> }> = [];
        const pinned = yield* pinnedCheckout({
          repo,
          worktrees: `${rig.root}/worktrees`,
          runId: "/../../../escape",
          forge: "github",
          project: "team/repo",
          iid: "1",
          head: "abc1234",
          run: recordingRunner(pinCalls, (_cmd, args) => {
            if (args[0] === "worktree" && args[1] === "list") {
              return {
                code: 0,
                stdout: `worktree ${repo}\nbranch refs/heads/master\n`,
                stderr: "",
              };
            }
            if (args[0] === "rev-parse") {
              return { code: 0, stdout: "abc1234\n", stderr: "" };
            }
            return { code: 0, stdout: "", stderr: "" };
          }),
        });
        expect("refused" in pinned).toBe(true);
        expect(
          Arr.filter(pinCalls, (call) => call.args[0] === "worktree" && call.args[1] === "add"),
        ).toEqual([]);
      }).pipe(Effect.ensuring(bin.restore().pipe(Effect.andThen(rig.close()), Effect.ignore)));
    }),
  ));

test("handlers.addMachine rejects empty, leading-dash, whitespace, and control-character target or label", () =>
  run(
    Effect.gen(function* () {
      const started: Array<{ to: string; as: string; job: string }> = [];
      const addMachine = addMachineHandler({
        uuid: Effect.succeed("job-1"),
        start: (to, as, job) => Effect.sync(() => void started.push({ to, as, job })),
      });

      const invalidInputs = [
        { target: "", label: "vm" },
        { target: "mk@vm", label: "" },
        { target: "   ", label: "vm" },
        { target: "-oProxyCommand=sh", label: "vm" },
        { target: "mk@vm", label: "--help" },
        { target: "mk@vm -oFoo=bar", label: "vm" },
        { target: " mk@vm", label: "vm" },
        { target: "mk@vm", label: "my vm" },
        { target: "mk@vm\t1", label: "vm" },
        { target: "mk@vm\n1", label: "vm" },
        { target: "mk@vm\u0000", label: "vm" },
        { target: "mk@vm", label: "vm\u001b" },
        { target: "mk@vm", label: "vm\u007f" },
        { target: "mk@vm\u009b", label: "vm" },
        { target: "mk@vm", label: "vm\u009b" },
      ];

      for (const input of invalidInputs) {
        const result = yield* addMachine(input).pipe(Effect.result);
        expect(
          Result.isFailure(result),
          `expected failure for target=${input.target} label=${input.label}`,
        ).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure).toBeInstanceOf(ActionFailed);
        }
      }
      expect(started).toEqual([]);

      const ok = yield* addMachine({ target: "mk@vm-mk", label: "vm-mk" });
      expect(ok).toBe("job-1");
      expect(started).toEqual([{ to: "mk@vm-mk", as: "vm-mk", job: "job-1" }]);
    }),
  ));

test("muxArgv, machineConnect, and addToCore place -- before positional arguments", () =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        expect(muxArgv("ssh", "/tmp/ctl", "check", "-oProxyCommand=sh")).toEqual([
          "ssh",
          "-F",
          "/dev/null",
          "-S",
          "/tmp/ctl",
          "-O",
          "check",
          "--",
          "-oProxyCommand=sh",
        ]);
        expect(
          muxArgv("ssh", "/tmp/ctl", "forward", "-oProxyCommand=sh", "-L", "8080:127.0.0.1:8080"),
        ).toEqual([
          "ssh",
          "-F",
          "/dev/null",
          "-S",
          "/tmp/ctl",
          "-O",
          "forward",
          "-L",
          "8080:127.0.0.1:8080",
          "--",
          "-oProxyCommand=sh",
        ]);

        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-ssh-hardening-" });
        const argvLog = `${dir}/argv.log`;
        const fakeCollie = `${dir}/collie`;
        yield* fs.writeFileString(
          fakeCollie,
          `#!/bin/sh
: > "${argvLog}"
for a in "$@"; do printf '%s\\n' "$a" >> "${argvLog}"; done
echo '{"ok":true,"data":{"path":"/tmp/ctl"}}'
`,
          { mode: 0o755 },
        );

        const connected = yield* machineConnect(
          [fakeCollie],
          {
            id: "evil",
            label: "--help",
            target: "-oProxyCommand=sh",
            session: "default",
            enabled: true,
          },
          () => Effect.void,
        );
        expect(connected).toBe("/tmp/ctl");
        const connectArgv = Arr.filter(
          Str.split(yield* fs.readFileString(argvLog), "\n"),
          (line) => line !== "",
        );
        expect(connectArgv).toEqual([
          "--json",
          "machine",
          "connect",
          "--target=-oProxyCommand=sh",
          "--",
          "--help",
        ]);

        yield* addToCore([fakeCollie], "--help", "-oProxyCommand=sh");
        const addArgv = Arr.filter(
          Str.split(yield* fs.readFileString(argvLog), "\n"),
          (line) => line !== "",
        );
        expect(addArgv).toEqual([
          "--json",
          "machine",
          "add",
          "--target=-oProxyCommand=sh",
          "--",
          "--help",
        ]);
      }),
    ),
  ));
