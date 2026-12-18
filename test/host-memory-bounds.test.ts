import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Predicate, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import type { MrPanel, MrState } from "../src/board-model";
import { questionsSince } from "../src/compactors";
import { readEnv } from "../src/env";
import { Herdr } from "../src/herdr";
import { heldFor, managersHear } from "../src/manager-wake";
import { settleMerges } from "../src/merges";
import type { MrPanels } from "../src/merges";
import { newsPath, settle } from "../src/news";
import { Projects } from "../src/project";
import { openingChat, sourceMarkOf, sourceMoved } from "../src/run-actions";
import { news } from "../src/side-jobs";
import { machineHerd } from "../src/steering";
import { deriveSuggestions } from "../src/suggestions";
import { newQueuedTask, writeTask } from "../src/task";
import { clearVerifyCache, environmentOf, installedAt } from "../src/verify";
import { MR, gitlab, runWithForge, seeded } from "./merges.test-utils";
import { memoryRecords, runEffect } from "./support/effect";
import { runFacts } from "./support/records";
import { task } from "./support/task";

const fakeHandle = (stdout: string, code = 0) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    stdout: Stream.make(new TextEncoder().encode(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.never,
  });

test("settleMerges prunes opts.panels and opts.checked alongside opts.states for inactive Runs", () =>
  runWithForge(
    Effect.gen(function* () {
      const { stateDir, run } = yield* seeded();
      const activeId = "gitlab.cego.dk/mk/collie!65";
      const staleId = "gitlab.cego.dk/mk/collie!12";
      const panel: MrPanel = { _tag: "Unavailable", reason: "cached" };
      const now = 1_000_000;

      const states = new Map<string, MrState>([
        [activeId, "open"],
        [staleId, "open"],
      ]);
      const panels: MrPanels = new Map([
        [activeId, { at: now, panel }],
        [staleId, { at: now, panel }],
      ]);
      const checked = new Map<string, number>([
        [activeId, now],
        [staleId, now],
      ]);

      const activeView = task({
        id: "t-active",
        run: run.id,
        runs: [run.id],
        mr: MR,
        state: "active",
      });

      yield* settleMerges({
        stateDir,
        cwd: stateDir,
        runs: [run],
        views: [activeView],
        run: gitlab("open", []),
        record: () => Effect.void,
        stop: () => Effect.void,
        now,
        checked,
        states,
        panels,
        making: new Set(),
      });

      expect(states.has(staleId)).toBe(false);
      expect(panels.has(staleId)).toBe(false);
      expect(checked.has(staleId)).toBe(false);
      expect(states.has(activeId)).toBe(true);
      expect(panels.has(activeId)).toBe(true);
      expect(checked.has(activeId)).toBe(true);
    }),
  ));

test("managersHear prunes projectOfRun entries for completed Runs", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-mgr-hear-" });
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_CWD: dir });
      const readCalls: Array<string> = [];

      const projectsStub = Projects.of({
        get: (id) =>
          Effect.sync(() => {
            readCalls.push(id);
            return null;
          }),
        list: Effect.succeed([]),
        put: (project) => Effect.succeed(project),
        locked: (_id, effect) => effect,
        dismissed: () => Effect.succeed([]),
        dismiss: () => Effect.void,
      });

      yield* managersHear(
        env,
        [
          { id: "run-completed-1", project: "proj-alpha" },
          { id: "run-active-2", project: "proj-alpha" },
        ],
        [],
      ).pipe(Effect.provideService(Projects, projectsStub));

      yield* managersHear(env, [{ id: "run-active-2", project: "proj-alpha" }], []).pipe(
        Effect.provideService(Projects, projectsStub),
      );

      readCalls.length = 0;
      yield* managersHear(env, [], ["run-completed-1"]).pipe(
        Effect.provideService(Projects, projectsStub),
      );
      expect(readCalls).toEqual([]);

      yield* managersHear(env, [], ["run-active-2"]).pipe(
        Effect.provideService(Projects, projectsStub),
      );
      expect(readCalls).toEqual(["proj-alpha"]);
    }).pipe(Effect.scoped),
  ));

test("side-jobs news prunes projectOfRun on Run completion even while unarchived in runs", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-news-prune-" });
      const env = readEnv({ COLLIE_STATE_DIR: dir, COLLIE_USER_DIR: dir, COLLIE_CWD: dir });
      const readCalls: Array<string> = [];

      const projectsStub = Projects.of({
        get: (id) =>
          Effect.sync(() => {
            readCalls.push(id);
            return null;
          }),
        list: Effect.succeed([]),
        put: (project) => Effect.succeed(project),
        locked: (_id, effect) => effect,
        dismissed: () => Effect.succeed([]),
        dismiss: () => Effect.void,
      });

      yield* writeTask({
        id: "task-news-1",
        workspace: "w-news",
        label: "project | News",
        cwd: dir,
        herd: "herd-1",
        project: { installation: "inst-here", id: "proj-alpha" },
        created_at: "2026-10-01T09:00:00Z",
      });
      yield* fs.writeFileString(`${dir}/installation`, "inst-here\n");

      const sessions = [{ herd: "herd-1", herdr: new Herdr(env) }];
      const activeBefore = runFacts({
        id: "run-news-done-1",
        dir: `${dir}/runs/run-news-done-1`,
        task: "task-news-1",
        state: "running",
      });
      const activeOther = runFacts({
        id: "run-news-live-2",
        dir: `${dir}/runs/run-news-live-2`,
        task: "task-news-1",
        state: "running",
      });

      yield* news(env, sessions, [activeBefore, activeOther], [], new Map()).pipe(
        Effect.provideService(Projects, projectsStub),
      );

      const completedStillUnarchived = runFacts({
        id: "run-news-done-1",
        dir: `${dir}/runs/run-news-done-1`,
        task: "task-news-1",
        state: "succeeded",
        finished: "2026-10-01T10:00:00Z",
      });

      yield* news(env, sessions, [completedStillUnarchived, activeOther], [], new Map()).pipe(
        Effect.provideService(Projects, projectsStub),
      );

      readCalls.length = 0;
      yield* managersHear(env, [], ["run-news-done-1"]).pipe(
        Effect.provideService(Projects, projectsStub),
      );
      expect(readCalls).toEqual([]);

      yield* managersHear(env, [], ["run-news-live-2"]).pipe(
        Effect.provideService(Projects, projectsStub),
      );
      expect(readCalls).toEqual(["proj-alpha"]);
    }).pipe(Effect.provide(memoryRecords), Effect.scoped),
  ));

test("side-jobs news keeps projectOfRun while a completed Run's News is held, then prunes once settled", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-news-held-" });
      const env = readEnv({
        COLLIE_STATE_DIR: dir,
        COLLIE_USER_DIR: dir,
        COLLIE_CWD: dir,
        HC_SOCKET: `${dir}/hc.sock`,
      });
      const herd = yield* machineHerd(env);
      const readCalls: Array<string> = [];

      const pausedProject = {
        id: "proj-held",
        name: "Held",
        created_at: "2026-10-01T09:00:00Z",
        wake: { paused: true },
      };

      const projectsStub = Projects.of({
        get: (id) =>
          Effect.sync(() => {
            readCalls.push(id);
            return id === "proj-held" ? pausedProject : null;
          }),
        list: Effect.succeed([pausedProject]),
        put: (project) => Effect.succeed(project),
        locked: (_id, effect) => effect,
        dismissed: () => Effect.succeed([]),
        dismiss: () => Effect.void,
      });

      yield* writeTask({
        id: "task-held-1",
        workspace: "w-held",
        label: "project | Held",
        cwd: dir,
        herd,
        project: { installation: "inst-here", id: "proj-held" },
        created_at: "2026-10-01T09:00:00Z",
      });
      yield* fs.writeFileString(`${dir}/installation`, "inst-here\n");

      const sessions = [{ herd, herdr: new Herdr(env) }];
      const activeRun = runFacts({
        id: "run-held-done-1",
        dir: `${dir}/runs/run-held-done-1`,
        task: "task-held-1",
        state: "running",
      });

      yield* news(env, sessions, [activeRun], [], new Map()).pipe(
        Effect.provideService(Projects, projectsStub),
      );

      const completedRun = runFacts({
        id: "run-held-done-1",
        dir: `${dir}/runs/run-held-done-1`,
        task: "task-held-1",
        state: "succeeded",
        finished: "2026-10-01T10:00:00Z",
      });

      yield* news(env, sessions, [completedRun], [], new Map()).pipe(
        Effect.provideService(Projects, projectsStub),
      );

      const afterFirstRound = yield* heldFor(env, "proj-held");
      expect(Arr.map(afterFirstRound.items, (item) => item.run)).toEqual(["run-held-done-1"]);

      yield* news(env, sessions, [completedRun], [], new Map()).pipe(
        Effect.provideService(Projects, projectsStub),
      );

      const afterSecondRound = yield* heldFor(env, "proj-held");
      expect(Arr.map(afterSecondRound.items, (item) => item.run)).toEqual(["run-held-done-1"]);

      const file = yield* newsPath(env.stateDir, herd);
      for (const item of afterSecondRound.items) {
        yield* settle(file, item.key, "read", "manager:proj-held");
      }

      yield* news(env, sessions, [completedRun], [], new Map()).pipe(
        Effect.provideService(Projects, projectsStub),
      );

      readCalls.length = 0;
      yield* managersHear(env, [], ["run-held-done-1"]).pipe(
        Effect.provideService(Projects, projectsStub),
      );
      expect(readCalls).toEqual([]);
    }).pipe(Effect.provide(memoryRecords), Effect.scoped),
  ));

test("installedCache bounds retained entries while keeping hot roots cached", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const realFs = yield* FileSystem.FileSystem;
      const base = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-inst-cache-" });
      const readDirCalls = new Map<string, number>();

      const countingFs: FileSystem.FileSystem = {
        ...realFs,
        readDirectory: (at, options) =>
          Effect.suspend(() => {
            readDirCalls.set(at, (readDirCalls.get(at) ?? 0) + 1);
            return realFs.readDirectory(at, options);
          }),
      };

      const coldRoot = `${base}/cold`;
      const hotRoot = `${base}/hot`;

      yield* installedAt(coldRoot).pipe(Effect.provideService(FileSystem.FileSystem, countingFs));
      yield* installedAt(hotRoot).pipe(Effect.provideService(FileSystem.FileSystem, countingFs));

      for (let i = 0; i < 300; i++) {
        yield* installedAt(`${base}/fill-${i}`).pipe(
          Effect.provideService(FileSystem.FileSystem, countingFs),
        );
        if (i % 50 === 0) {
          yield* installedAt(hotRoot).pipe(
            Effect.provideService(FileSystem.FileSystem, countingFs),
          );
        }
      }

      const hotBefore = readDirCalls.get(`${hotRoot}/node_modules`) ?? 0;
      const coldBefore = readDirCalls.get(`${coldRoot}/node_modules`) ?? 0;

      yield* installedAt(hotRoot).pipe(Effect.provideService(FileSystem.FileSystem, countingFs));
      yield* installedAt(coldRoot).pipe(Effect.provideService(FileSystem.FileSystem, countingFs));

      expect(readDirCalls.get(`${hotRoot}/node_modules`)).toBe(hotBefore);
      expect(readDirCalls.get(`${coldRoot}/node_modules`)).toBe(coldBefore + 1);
    }).pipe(Effect.scoped),
  ));

test("places and packageRootsCache bound retained entries while keeping hot cwds cached", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const realFs = yield* FileSystem.FileSystem;
      const base = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-place-cache-" });
      const execPath = `${base}/tool`;
      yield* realFs.writeFileString(execPath, "#!/bin/sh\n");

      const revParseCalls = new Map<string, number>();
      const lsFilesCalls = new Map<string, number>();

      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") {
          return Effect.succeed(fakeHandle("", 1));
        }
        const cwd = command.options.cwd ?? "";
        if (command.args[0] === "rev-parse") {
          revParseCalls.set(cwd, (revParseCalls.get(cwd) ?? 0) + 1);
          return Effect.succeed(fakeHandle(".git/index\n"));
        }
        if (command.args[0] === "ls-files") {
          lsFilesCalls.set(cwd, (lsFilesCalls.get(cwd) ?? 0) + 1);
          return Effect.succeed(fakeHandle("package.json\0"));
        }
        return Effect.succeed(fakeHandle("", 1));
      });

      const dirStat = yield* realFs.stat(base);
      const gitFs: FileSystem.FileSystem = {
        ...realFs,
        stat: (at) => (Str.endsWith("/.git")(at) ? Effect.succeed(dirStat) : realFs.stat(at)),
      };

      const runEnv = (cwd: string) =>
        environmentOf(execPath, cwd).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, gitFs),
        );

      const coldCwd = `${base}/repo-cold`;
      const hotCwd = `${base}/repo-hot`;

      yield* runEnv(coldCwd);
      yield* runEnv(hotCwd);

      for (let i = 0; i < 300; i++) {
        yield* runEnv(`${base}/repo-${i}`);
        if (i % 50 === 0) {
          yield* runEnv(hotCwd);
        }
      }

      const hotRevBefore = revParseCalls.get(hotCwd) ?? 0;
      const hotLsBefore = lsFilesCalls.get(hotCwd) ?? 0;
      const coldRevBefore = revParseCalls.get(coldCwd) ?? 0;
      const coldLsBefore = lsFilesCalls.get(coldCwd) ?? 0;

      yield* runEnv(hotCwd);
      yield* runEnv(coldCwd);

      expect(revParseCalls.get(hotCwd)).toBe(hotRevBefore);
      expect(lsFilesCalls.get(hotCwd)).toBe(hotLsBefore);
      expect(revParseCalls.get(coldCwd)).toBe(coldRevBefore + 1);
      expect(lsFilesCalls.get(coldCwd)).toBe(coldLsBefore + 1);
    }).pipe(Effect.scoped),
  ));

test("digests bounds retained executable digests while keeping hot executables cached", () =>
  runEffect(
    Effect.gen(function* () {
      clearVerifyCache();
      const realFs = yield* FileSystem.FileSystem;
      const base = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-digest-cache-" });
      const cwd = `${base}/repo`;

      const readFileCalls = new Map<string, number>();
      const countingFs: FileSystem.FileSystem = {
        ...realFs,
        readFile: (at) =>
          Effect.suspend(() => {
            readFileCalls.set(at, (readFileCalls.get(at) ?? 0) + 1);
            return realFs.readFile(at);
          }),
      };

      const spawner = ChildProcessSpawner.make(() => Effect.succeed(fakeHandle("", 1)));

      const coldExec = `${base}/exec-cold`;
      const hotExec = `${base}/exec-hot`;
      yield* realFs.writeFileString(coldExec, "cold");
      yield* realFs.writeFileString(hotExec, "hot");

      const runExec = (exec: string) =>
        environmentOf(exec, cwd).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, countingFs),
        );

      yield* runExec(coldExec);
      yield* runExec(hotExec);

      for (let i = 0; i < 560; i++) {
        const exec = `${base}/exec-${i}`;
        yield* realFs.writeFileString(exec, `e-${i}`);
        yield* runExec(exec);
        if (i % 100 === 0) {
          yield* runExec(hotExec);
        }
      }

      const hotReal = yield* realFs.realPath(hotExec);
      const coldReal = yield* realFs.realPath(coldExec);
      const hotBefore = readFileCalls.get(hotReal) ?? 0;
      const coldBefore = readFileCalls.get(coldReal) ?? 0;

      yield* runExec(hotExec);
      yield* runExec(coldExec);

      expect(readFileCalls.get(hotReal)).toBe(hotBefore);
      expect(readFileCalls.get(coldReal)).toBe(coldBefore + 1);
    }).pipe(Effect.scoped),
  ));

test("questionsRead bounds retained entries while keeping hot question files cached", () =>
  runEffect(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const base = yield* realFs.makeTempDirectoryScoped({ prefix: "collie-qread-cache-" });

      const readCalls = new Map<string, number>();
      const countingFs: FileSystem.FileSystem = {
        ...realFs,
        readFileString: (at, encoding) =>
          Effect.suspend(() => {
            readCalls.set(at, (readCalls.get(at) ?? 0) + 1);
            return realFs.readFileString(at, encoding);
          }),
      };

      const makeDir = (name: string) =>
        Effect.gen(function* () {
          const dir = `${base}/${name}`;
          yield* realFs.makeDirectory(dir, { recursive: true });
          yield* realFs.writeFileString(`${dir}/questions.jsonl`, "");
          return dir;
        });

      const coldDir = yield* makeDir("cold");
      const hotDir = yield* makeDir("hot");

      yield* questionsSince(coldDir, 0).pipe(
        Effect.provideService(FileSystem.FileSystem, countingFs),
      );
      yield* questionsSince(hotDir, 0).pipe(
        Effect.provideService(FileSystem.FileSystem, countingFs),
      );

      for (let i = 0; i < 560; i++) {
        const dir = yield* makeDir(`d-${i}`);
        yield* questionsSince(dir, 0).pipe(
          Effect.provideService(FileSystem.FileSystem, countingFs),
        );
        if (i % 100 === 0) {
          yield* questionsSince(hotDir, 0).pipe(
            Effect.provideService(FileSystem.FileSystem, countingFs),
          );
        }
      }

      const hotFile = `${hotDir}/questions.jsonl`;
      const coldFile = `${coldDir}/questions.jsonl`;
      const hotBefore = readCalls.get(hotFile) ?? 0;
      const coldBefore = readCalls.get(coldFile) ?? 0;

      yield* questionsSince(hotDir, 0).pipe(
        Effect.provideService(FileSystem.FileSystem, countingFs),
      );
      yield* questionsSince(coldDir, 0).pipe(
        Effect.provideService(FileSystem.FileSystem, countingFs),
      );

      expect(readCalls.get(hotFile)).toBe(hotBefore);
      expect(readCalls.get(coldFile)).toBe(coldBefore + 1);
    }).pipe(Effect.scoped),
  ));

test("openingChats and sourcesKept bound retained entries while keeping hot tasks cached", () => {
  const coldTask = "task-cold-bounds";
  const hotTask = "task-hot-bounds";
  const stateDir = "/tmp/state-bounds";

  const coldSem = openingChat(coldTask);
  const hotSem = openingChat(hotTask);
  sourceMoved(stateDir, coldTask);
  sourceMoved(stateDir, hotTask);

  for (let i = 0; i < 600; i++) {
    const t = `task-fill-${i}`;
    openingChat(t);
    sourceMoved(stateDir, t);
    if (i % 100 === 0) {
      expect(openingChat(hotTask)).toBe(hotSem);
      expect(sourceMarkOf(stateDir, hotTask)).toBe(1);
    }
  }

  expect(openingChat(hotTask)).toBe(hotSem);
  expect(openingChat(coldTask)).not.toBe(coldSem);

  expect(sourceMarkOf(stateDir, hotTask)).toBe(1);
  expect(sourceMarkOf(stateDir, coldTask)).toBe(0);
});

test("known checkout cache in suggestions bounds retained entries while keeping hot paths cached", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "collie-suggest-cache-" });
      const env = readEnv({ COLLIE_STATE_DIR: base, COLLIE_CWD: base });
      const remoteCalls = new Map<string, number>();

      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") {
          return Effect.succeed(fakeHandle("", 1));
        }
        const pathArg = Predicate.isString(command.args[1]) ? command.args[1] : "";
        if (command.args[2] === "remote") {
          remoteCalls.set(pathArg, (remoteCalls.get(pathArg) ?? 0) + 1);
          return Effect.succeed(fakeHandle("https://github.com/org/repo.git\n"));
        }
        if (command.args[2] === "rev-parse") {
          return Effect.succeed(fakeHandle(`${pathArg}\n${pathArg}/.git\n${pathArg}/.git\n`));
        }
        return Effect.succeed(fakeHandle("", 1));
      });

      const coldPath = `${base}/repo-cold`;
      const hotPath = `${base}/repo-hot`;
      const coldTask = yield* newQueuedTask({ instruction: "cold", cwd: coldPath });
      const hotTask = yield* newQueuedTask({ instruction: "hot", cwd: hotPath });
      const coldId = coldTask.id;
      const hotId = hotTask.id;

      yield* writeTask(coldTask);
      yield* writeTask(hotTask);

      const fillIds: Array<string> = [];
      for (let i = 0; i < 560; i++) {
        const queued = yield* newQueuedTask({
          instruction: `fill-${i}`,
          cwd: `${base}/repo-fill-${i}`,
        });
        fillIds.push(queued.id);
        yield* writeTask(queued);
      }

      const derive = (among: ReadonlyArray<string>) =>
        deriveSuggestions(env, among).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );

      yield* derive([coldId, hotId]);

      for (let i = 0; i < fillIds.length; i += 100) {
        yield* derive(fillIds.slice(i, i + 100));
        yield* derive([hotId]);
      }

      const hotBefore = remoteCalls.get(hotPath) ?? 0;
      const coldBefore = remoteCalls.get(coldPath) ?? 0;

      yield* derive([hotId]);
      yield* derive([coldId]);

      expect(remoteCalls.get(hotPath)).toBe(hotBefore);
      expect(remoteCalls.get(coldPath)).toBe(coldBefore + 1);
    }).pipe(Effect.provide(memoryRecords), Effect.scoped),
  ));
