import * as Str from "effect/String";
import { pipe } from "effect/Function";
import * as Option from "effect/Option";
import * as Arr from "effect/Array";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Clock, DateTime, Effect, FileSystem, Schema, flow, Result } from "effect";
import { CleanupReport } from "../src/board-model";
import { compactionSweeper, JOURNAL, runnersSweeper, sweep } from "../src/cleanup";
import { Herdr } from "../src/herdr";
import { runEffect } from "./support/effect";
import { hosted, settledRun } from "./support/hosted";
import { exec } from "./support/command";
import { BUILD } from "../src/host";
import { Rig } from "./support/recorder";
import type { ForgeModel } from "./support/forge";
import { ROOT, until, watching } from "./support/watching";
import { runDir } from "../src/engine";
import { isSettled } from "../src/lifecycle";
import { collie } from "./support/world";
import { stringifyJson } from "../src/json";

const DAY_MS = 24 * 60 * 60_000;
const Listed = flow(Schema.decodeUnknownResult(CleanupReport), Result.getOrThrow);
const Journaled = flow(
  Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Struct({ target: Schema.String }))),
  Result.getOrThrow,
);

const aged = (path: string, days: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const at = DateTime.toDateUtc(
      DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - days * DAY_MS),
    );
    if ((yield* fs.stat(path)).type === "Directory") {
      for (const name of yield* fs.readDirectory(path)) {
        yield* fs.utimes(`${path}/${name}`, at, at);
      }
    }
    yield* fs.utimes(path, at, at);
  });

const written = (path: string, text: string, days: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(
      pipe(
        path,
        Str.slice(
          0,
          Option.getOrElse(pipe(path, Str.lastIndexOf("/")), () => -1),
        ),
      ),
      { recursive: true },
    );
    yield* fs.writeFileString(path, text);
    yield* aged(path, days);
  });

test("cleanup removes state no Run's row owns once it is a day quiet, and keeps what it does not know", () =>
  hosted("collie-cleanup-state-", ({ world }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const state = world.state;
      const real = yield* settledRun(world, "hello");
      yield* written(`${state}/runs/old-x/run.json`, "{}", 2);
      yield* aged(`${state}/runs/old-x`, 2);
      yield* written(`${state}/runs/new-x/run.json`, "{}", 0);
      yield* written(`${state}/events.run-x.log`, "", 2);
      yield* written(`${state}/plans/p/plan.md`, "", 2);
      yield* aged(`${state}/plans`, 2);
      yield* written(`${state}/runs/.seq`, "7", 2);
      yield* written(`${state}/notes.txt`, "mine", 2);
      yield* written(`${state}/stop.run-deadbeef`, "", 2);
      yield* written(`${state}/stop.${real.id}`, "", 2);
      yield* written(`${state}/agents/abc123/deliveries.jsonl`, '{"run":"run-deadbeef"}\n', 2);
      yield* aged(`${state}/agents/abc123`, 2);
      yield* written(
        `${state}/agents/def456/deliveries.jsonl`,
        `{"run":"run-deadbeef"}\n{"run":"${real.id}"}\n`,
        2,
      );
      yield* aged(`${state}/agents/def456`, 2);
      yield* written(`${state}/requests/run-start/old.json`, "{}", 31);
      yield* written(`${state}/requests/run-start/new.json`, "{}", 1);
      yield* written(`${state}/schedules/daily/schedule.json`, "{}", 2);
      yield* aged(`${state}/schedules`, 2);

      const listed = Listed((yield* collie(world, ["cleanup"])).envelope.data);
      const removable = Arr.map(
        Arr.filter(listed.remove, (item) => item.kind === "state"),
        (item) => pipe(item.target, Str.slice(state.length + 1)),
      ).sort();
      expect(removable).toEqual([
        "events.run-x.log",
        "plans",
        "requests/run-start/old.json",
        "runs/.seq",
        "runs/old-x",
        "stop.run-deadbeef",
      ]);
      expect(listed.keep).toContainEqual({
        kind: "state",
        target: `${state}/runs/new-x`,
        reason: "changed in the last day",
      });
      expect(listed.keep).toContainEqual({
        kind: "state",
        target: `${state}/notes.txt`,
        reason: "not a kind Collie knows",
      });
      expect(listed.keep).toContainEqual({
        kind: "state",
        target: `${state}/schedules`,
        reason: "the Schedules this host fires",
      });

      const swept = yield* collie(world, ["cleanup", "--apply"]);
      expect(swept.envelope).toMatchObject({ ok: true });
      for (const gone of removable) {
        expect([gone, yield* fs.exists(`${state}/${gone}`)]).toEqual([gone, false]);
      }
      for (const kept of [
        "notes.txt",
        "runs/new-x",
        `stop.${real.id}`,
        "agents/abc123",
        "agents/def456",
        "requests/run-start/new.json",
        "schedules/daily/schedule.json",
        `runs/${real.id}`,
        "host.db",
      ]) {
        expect([kept, yield* fs.exists(`${state}/${kept}`)]).toEqual([kept, true]);
      }
      const shown = yield* collie(world, ["run", "show", real.id]);
      expect(shown.envelope).toMatchObject({ ok: true });
    }),
  ));

test("cleanup lists nothing of a running check's record, fresh or a day old", () =>
  hosted("collie-cleanup-checks-", ({ world }) =>
    Effect.gen(function* () {
      const state = world.state;
      yield* written(`${state}/running-checks/run-deadbeef@1-a.json`, "{}", 0);
      yield* written(`${state}/running-checks/run-deadbeef@2-b.json`, "{}", 2);
      yield* aged(`${state}/running-checks`, 2);

      const listed = Listed((yield* collie(world, ["cleanup"])).envelope.data);
      const named = Arr.filter([...listed.remove, ...listed.keep], (item) =>
        pipe(item.target, Str.includes("running-checks")),
      );
      expect(named).toEqual([]);
    }),
  ));

let rig: Rig;
beforeEach(() =>
  runEffect(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* rig.startCore();
    }),
  ),
);
afterEach(() => runEffect(rig.close()));

const control = (agent: string, pid: number | null, command: string | null) =>
  written(
    `${rig.stateDir}/compaction/${agent}/control.json`,
    stringifyJson({
      agent,
      harness: "codex",
      cwd: rig.projectDir,
      dir: `${rig.stateDir}/compaction/${agent}`,
      endpoint: null,
      pid,
      command,
      attempt: null,
    }),
    0,
  );

test("a gone agent's compaction controls go and its endpoint is stopped; a listed one's stay", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* rig.addAgent("alive");
      const endpoint = Bun.spawn(["sleep", "987"]);
      yield* Effect.addFinalizer(() => Effect.sync(() => endpoint.kill("SIGKILL")));
      yield* control("gone", endpoint.pid, "sleep 987");
      yield* control("alive", null, null);

      const report = yield* sweep(
        [compactionSweeper(rig.stateDir, [new Herdr(rig.pluginEnv())])],
        rig.stateDir,
        "host",
      );
      expect(Arr.map(report.remove, (item) => item.target)).toEqual([
        `${rig.stateDir}/compaction/gone`,
      ]);
      expect(yield* fs.exists(`${rig.stateDir}/compaction/gone`)).toBe(false);
      expect(yield* fs.exists(`${rig.stateDir}/compaction/alive`)).toBe(true);
      yield* Effect.promise(() => endpoint.exited);
      expect(endpoint.signalCode).toBe("SIGTERM");
    }),
  ));

test("a gone agent's recorded pid now running something else is not signalled", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const other = Bun.spawn(["sleep", "988"]);
      yield* Effect.addFinalizer(() => Effect.sync(() => other.kill("SIGKILL")));
      yield* control("gone", other.pid, "sleep 987");

      yield* sweep(
        [compactionSweeper(rig.stateDir, [new Herdr(rig.pluginEnv())])],
        rig.stateDir,
        "host",
      );
      expect(yield* fs.exists(`${rig.stateDir}/compaction/gone`)).toBe(false);
      other.kill("SIGKILL");
      yield* Effect.promise(() => other.exited);
      expect(other.signalCode).toBe("SIGKILL");
    }),
  ));

test("cleanup keeps every compaction control when core will not list its agents", () =>
  runEffect(
    Effect.gen(function* () {
      yield* written(`${rig.stateDir}/compaction/gone/control.json`, "{}", 0);
      const herdr = new Herdr(rig.pluginEnv({ HC_SOCKET: `${rig.root}/no-core.sock` }));

      const judged = yield* compactionSweeper(rig.stateDir, [herdr]).judge;
      expect(judged.remove).toEqual([]);
      expect(judged.keep).toEqual([
        {
          kind: "compaction",
          target: `${rig.stateDir}/compaction/gone`,
          reason: "could not ask core what is live",
        },
      ]);
    }),
  ));

test("of three downloaded runner versions, only the one neither running nor newest goes", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = `${rig.stateDir}/runners`;
      for (const version of ["0.9.0", "0.10.0", "0.11.1"]) {
        yield* written(`${dir}/${version}/collie-linux-x64`, "bin", 0);
        yield* written(`${dir}/${version}/collie-linux-x64.sig`, "sig", 0);
      }

      const report = yield* sweep([runnersSweeper(dir, "0.10.0")], rig.stateDir, "host");
      expect(Arr.map(report.remove, (item) => item.target)).toEqual([`${dir}/0.9.0`]);
      expect((yield* fs.readDirectory(dir)).sort()).toEqual(["0.10.0", "0.11.1"]);
    }),
  ));

test("of three runner copies Desktop's onboarding placed, only the one neither running nor newest goes", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = `${rig.root}/runners`;
      for (const version of ["0.9.0", "0.10.0", "0.11.1"]) {
        yield* written(`${dir}/collie-${version}`, "bin", 0);
      }

      const report = yield* sweep([runnersSweeper(dir, "0.10.0")], rig.stateDir, "host");
      expect(Arr.map(report.remove, (item) => item.target)).toEqual([`${dir}/collie-0.9.0`]);
      expect((yield* fs.readDirectory(dir)).sort()).toEqual(["collie-0.10.0", "collie-0.11.1"]);
    }),
  ));

const NO_FORGE: ForgeModel = { installed: true, loggedIn: [], login: "mk", mrs: [] };

test("the host's cleanup keeps the running and the newest downloaded runner and removes an older one", () => {
  const host = watching(rig, undefined, {}, true);
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const runners = `${host.dir()}/runners`;
          for (const version of ["0.0.1", BUILD, "999.0.0"]) {
            yield* written(`${runners}/${version}/collie-linux-x64`, "bin", 0);
          }

          yield* (yield* host.door).sweep({ request: "c-1" });
          expect((yield* fs.readDirectory(runners)).sort()).toEqual([BUILD, "999.0.0"].sort());
        }),
      );
    }),
  );
});

test("the host's cleanup removes the git checkouts in a settled Run's directory and keeps a running Run's", () => {
  const host = watching(rig, undefined, {}, true);
  return host.runEffect(
    Effect.gen(function* () {
      const forge = yield* host.gitlab(NO_FORGE);
      yield* host.session(
        forge,
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const git = (cwd: string, ...args: Array<string>) => exec(["git", ...args], { cwd });
          const repo = `${rig.root}/repo`;
          yield* fs.makeDirectory(repo, { recursive: true });
          yield* git(repo, "init", "-q", "-b", "master");
          yield* git(
            repo,
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.test",
            "commit",
            "-qm",
            "initial",
            "--allow-empty",
          );
          const runOf = (entry: string, request: string, input: Record<string, string>) =>
            Effect.gen(function* () {
              const { runId } = yield* host.started(
                `${ROOT}test/fixtures/workflows/${entry}`,
                request,
                input,
              );
              const dir = runDir(host.dir(), runId);
              yield* fs.makeDirectory(dir, { recursive: true });
              return { id: runId, dir };
            });
          const done = yield* runOf("hello.workflow.ts", "r-done", { name: "x" });
          yield* until(
            () => host.status(done.id),
            (view) => view !== null && view !== undefined && isSettled(view),
          );
          const running = yield* runOf("asks.workflow.ts", "r-live", { goal: "x" });
          yield* until(
            () => host.status(running.id),
            (view) => (view?.waiting.length ?? 0) > 0,
          );
          const checkouts = (dir: string, name: string) =>
            Effect.gen(function* () {
              const clone = `${dir}/trial/clone`;
              const tree = `${dir}/trial/tree`;
              yield* git(repo, "clone", "-q", repo, clone);
              yield* git(repo, "worktree", "add", "-q", "-b", name, tree);
              return { clone, tree };
            });
          const ended = yield* checkouts(done.dir, "ended");
          const live = yield* checkouts(running.dir, "live");
          yield* git(repo, "worktree", "lock", ended.tree);
          const shared = `${done.dir}/trial/shared`;
          const borrowed = `${running.dir}/trial/borrowed`;
          yield* git(repo, "clone", "-q", repo, shared);
          yield* git(shared, "worktree", "add", "-q", "-b", "borrowed", borrowed);
          const oddly = `${done.dir}/trial/oddly`;
          const odd = `${running.dir}/trial/odd\nname`;
          yield* git(repo, "clone", "-q", repo, oddly);
          yield* git(oddly, "worktree", "add", "-q", "-b", "odd", odd);
          const separate = `${done.dir}/trial/separate`;
          yield* git(
            repo,
            "clone",
            "-q",
            "--separate-git-dir",
            `${rig.root}/separate.git`,
            repo,
            separate,
          );
          const newline = `${done.dir}/trial/new\nline`;
          yield* git(repo, "clone", "-q", repo, newline);
          const spacedDir = `${rig.root}/spaced.git `;
          const spaced = `${done.dir}/trial/spaced`;
          const spacedTree = `${done.dir}/trial/spaced.tree`;
          yield* git(repo, "clone", "-q", "--separate-git-dir", spacedDir, repo, spaced);
          yield* git(spaced, "worktree", "add", "-q", "-b", "spaced", spacedTree);
          const outer = `${done.dir}/trial/outer`;
          const inner = `${outer}/inner`;
          const outside = `${running.dir}/trial/outside`;
          yield* git(repo, "clone", "-q", repo, outer);
          yield* git(repo, "clone", "-q", repo, inner);
          yield* git(inner, "worktree", "add", "-q", "-b", "outside", outside);
          const holder = `${done.dir}/trial/holder`;
          const nested = `${holder}/nested`;
          yield* git(repo, "clone", "-q", repo, holder);
          yield* git(repo, "worktree", "add", "-q", "-b", "nested", nested);
          const base = `${done.dir}/trial/base`;
          const baseTree = `${done.dir}/trial/base.tree`;
          const held = `${baseTree}/held`;
          const heldTree = `${running.dir}/trial/held.tree`;
          yield* git(repo, "clone", "-q", repo, base);
          yield* git(base, "worktree", "add", "-q", "-b", "base", baseTree);
          yield* git(repo, "clone", "-q", repo, held);
          yield* git(held, "worktree", "add", "-q", "-b", "held", heldTree);
          yield* written(`${done.dir}/handoffs/note.md`, "kept", 0);
          yield* written(`${done.dir}/log.txt`, "kept", 0);

          yield* (yield* host.door).sweep({ request: "c-1" });
          for (const path of [
            ended.clone,
            ended.tree,
            separate,
            newline,
            spaced,
            spacedTree,
            holder,
          ]) {
            expect([path, yield* fs.exists(path)]).toEqual([path, false]);
          }
          for (const path of [
            live.clone,
            live.tree,
            shared,
            oddly,
            outer,
            inner,
            base,
            held,
            `${done.dir}/log.txt`,
            `${done.dir}/handoffs/note.md`,
          ]) {
            expect([path, yield* fs.exists(path)]).toEqual([path, true]);
          }
          expect((yield* git(borrowed, "rev-parse", "HEAD")).exitCode).toBe(0);
          expect((yield* git(odd, "rev-parse", "HEAD")).exitCode).toBe(0);
          expect((yield* git(outside, "rev-parse", "HEAD")).exitCode).toBe(0);
          expect((yield* git(baseTree, "rev-parse", "HEAD")).exitCode).toBe(0);
          expect((yield* git(heldTree, "rev-parse", "HEAD")).exitCode).toBe(0);
          expect(
            (yield* git(rig.root, "--git-dir", spacedDir, "worktree", "list", "--porcelain"))
              .stdout,
          ).not.toContain(spacedTree);
          const listed = (yield* git(repo, "worktree", "list", "--porcelain")).stdout;
          expect(listed).toContain(`worktree ${live.tree}`);
          expect(listed).not.toContain(ended.tree);
          expect(listed).not.toContain(nested);
          const journaled = Arr.map(
            Str.split(Str.trim(yield* fs.readFileString(`${host.dir()}/${JOURNAL}`)), "\n"),
            (line) => Journaled(line).target,
          );
          expect(journaled).toEqual(expect.arrayContaining([ended.clone, ended.tree, nested]));
        }),
      );
    }),
  );
});
