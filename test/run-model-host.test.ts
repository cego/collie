import { recordsAt } from "./support/records";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Order, Result, Schema, Stream, flow } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { TaskView } from "../src/board-model";
import { buildBoard } from "../src/board";
import { currentEnv } from "../src/env";
import { Herdr } from "../src/herdr";
import { agentsIn, liveHerds } from "../src/herds";
import { connect, frontDoor, socketOf } from "../src/host";
import { shell } from "../src/mr";
import { factsOfView, newestFirst } from "../src/runs";
import type { RunFacts } from "../src/runs";
import { FakeBin } from "./support/bin";
import { exec } from "./support/command";
import { forgeOnPath, serveForges } from "./support/forge";
import { until } from "./support/host";
import { tellHost } from "../src/tell-host";
import { collie, proves } from "./support/world";

const encodeJson = flow(
  Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);

const MERGED = "mr:gitlab.example.com/mk/project!7";
const UNKNOWN = "mr:gitlab.example.com/mk/project!8";

const comparable = (view: TaskView) => {
  const { revision: _, age: __, ...rest } = view;
  return rest;
};

const readBranchHead = (run: RunFacts) =>
  run.branch === null
    ? Effect.succeed(null)
    : Effect.map(
        shell("git", ["rev-parse", "--verify", "--quiet", `${run.branch}^{commit}`], run.cwd),
        (read) => (read.code === 0 && Str.trim(read.stdout) !== "" ? Str.trim(read.stdout) : null),
      );

test("each change made outside the host reaches the board once the host is told of it, and equals a board read from disk", () =>
  proves(
    "collie-run-model-host-",
    (world, core) =>
      Effect.gen(function* () {
        const env = yield* currentEnv.pipe(Effect.orDie);
        const bin = yield* FakeBin.make(`${world.home}/bin`);
        const gitlab = yield* forgeOnPath(bin, "gitlab", {
          installed: true,
          loggedIn: ["gitlab.example.com"],
          login: "me",
          mrs: [
            {
              project: "gitlab.example.com/mk/project",
              iid: "7",
              state: "merged",
              title: "Cards",
            },
          ],
        });
        const COLLIE_FORGE_API = yield* serveForges(gitlab);
        yield* bin.restore();
        const extra = {
          PATH: `${bin.dir}:${Bun.env.PATH}`,
          COLLIE_FORGE_API,
        };
        const start = (args: ReadonlyArray<string>) =>
          collie(world, ["run", "start", ...args], extra).pipe(
            Effect.tap(({ envelope }) => Effect.sync(() => expect(envelope.ok).toBe(true))),
            Effect.flatMap(({ envelope }) =>
              Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(envelope.data),
            ),
            Effect.map(({ runId }) => runId),
            Effect.orDie,
          );
        const git = (cwd: string, ...args: ReadonlyArray<string>) =>
          exec(["git", "-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args]);
        yield* git(world.project, "symbolic-ref", "HEAD", "refs/heads/master");
        yield* (yield* FileSystem.FileSystem).makeDirectory(`${world.project}/.collie`);
        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${world.project}/.collie/verify.json`,
          encodeJson([{ name: "test", executable: "/usr/bin/true", argv: [], cwd: "worktree" }]),
        );
        yield* git(world.project, "add", ".collie/verify.json");
        yield* git(world.project, "commit", "-q", "-m", "one");
        yield* git(world.project, "update-ref", "refs/remotes/origin/master", "HEAD");
        yield* git(
          world.project,
          "remote",
          "add",
          "origin",
          "git@gitlab.example.com:mk/project.git",
        );
        const files = yield* start(["plain", "--input", "note=files"]);
        const store = yield* start(["plain", "--input", "note=store"]);
        const merged = yield* start(["targeted", "--input", `target=${MERGED}`]);
        const branched = yield* start([
          "checks-branch",
          "--input",
          "work=ship",
          "--input",
          `mr=${UNKNOWN}`,
        ]);
        const agent = yield* start([
          "agent",
          "--input",
          "target=worktree",
          "--input",
          `cwd=${world.project}`,
          "--input",
          "skip=false",
        ]);

        const door = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        const seen: Array<Map<string, TaskView>> = [];
        const board = new Map<string, TaskView>();
        yield* door.board().pipe(
          Stream.runForEach((message) =>
            Effect.sync(() => {
              if (message._tag === "Snapshot") {
                board.clear();
                for (const task of message.tasks) {
                  board.set(task.id, task);
                }
              } else if (message._tag === "Upsert") {
                board.set(message.task.id, message.task);
              } else if (message._tag === "Remove") {
                board.delete(message.id);
              } else {
                return;
              }
              seen.push(new Map(board));
            }),
          ),
          Effect.forkScoped,
        );
        const cardOf = (tasks: Map<string, TaskView>, run: string) =>
          Arr.findFirst([...tasks.values()], (view) => view.runs.includes(run));
        const arrival = (from: number, wanted: (tasks: Map<string, TaskView>) => boolean) =>
          until(
            () => Effect.sync(() => Arr.findFirst(seen.slice(from), wanted)),
            Option.isSome,
          ).pipe(
            Effect.asVoid,
            Effect.catchDefect((defect) =>
              Effect.die(
                new Error(
                  `${String(defect)}\nwaiting for: ${String(wanted)}\nthe board: ${encodeJson(
                    Arr.map([...board.values()], ({ runs, state, sentence, agents, checks }) => ({
                      runs,
                      state,
                      sentence,
                      agents: agents.length,
                      checks,
                    })),
                  )}`,
                ),
              ),
            ),
          );
        const cardText = (tasks: Map<string, TaskView>, run: string) =>
          encodeJson(Option.getOrNull(Option.map(cardOf(tasks, run), comparable)));
        const changedFrom = (run: string) => {
          const before = cardText(board, run);
          return (tasks: Map<string, TaskView>) => cardText(tasks, run) !== before;
        };

        const client = yield* connect(world.state).pipe(Effect.orDie);
        // WARNING: nothing is watched; a write the host did not make reaches it when it is told.
        const told = (path: string) => tellHost(world.state, [path]);
        const spawning = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
        const fromDisk = Effect.gen(function* () {
          const views = yield* client.runs({ _tag: "live" }).pipe(Effect.orDie);
          const { alive } = yield* liveHerds(new Herdr(env), env).pipe(Effect.flatMap(agentsIn));
          const built = yield* buildBoard({
            env,
            runs: newestFirst(Arr.map(views, (view) => factsOfView(env.stateDir, view))),
            alive,
            offers: (runId) => door.offers({ runId }).pipe(Effect.orElseSucceed(() => [])),
            head: (run) =>
              readBranchHead(run).pipe(
                Effect.orElseSucceed(() => null),
                Effect.provideContext(spawning),
              ),
          });
          return new Map(Arr.map(built, (view) => [view.id, comparable(view)]));
        });
        const equalsDisk = Effect.gen(function* () {
          for (let tries = 0; ; tries++) {
            const told = seen.length;
            const model = new Map(
              Arr.map([...board.values()], (view) => [view.id, comparable(view)]),
            );
            const disk = yield* fromDisk;
            if (Bun.deepEquals(model, disk) || tries === 20) {
              expect(model).toEqual(disk);
              return;
            }
            yield* until(
              () => Effect.sync(() => seen.length),
              (now) => now > told,
            );
          }
        });
        const ended = (run: string) => (tasks: Map<string, TaskView>) => {
          const card = cardOf(tasks, run);
          return card._tag === "Some" && card.value.state !== "active";
        };
        yield* arrival(0, (tasks) => ended(files)(tasks) && ended(store)(tasks));
        yield* arrival(0, (tasks) => {
          const card = cardOf(tasks, agent);
          return card._tag === "Some" && card.value.agents.length > 0;
        });
        yield* equalsDisk;

        yield* arrival(0, (tasks) => {
          const card = cardOf(tasks, merged);
          return card._tag === "Some" && card.value.mrState === "merged";
        });
        yield* equalsDisk;

        const shipped = factsOfView(
          env.stateDir,
          Option.getOrThrow(
            Arr.findFirst(
              yield* client.runs({ _tag: "live" }).pipe(Effect.orDie),
              (view) => view.runId === branched,
            ),
          ),
        );
        expect(shipped.branch).not.toBeNull();
        yield* arrival(0, (tasks) => {
          const card = cardOf(tasks, branched);
          return card._tag === "Some" && card.value.checks?.state === "passed";
        });
        let mark = seen.length;
        yield* git(shipped.cwd, "commit", "-q", "--allow-empty", "-m", "two");
        // WARNING: an agent's turn ending tells the host, which has the git syncer read its branch.
        yield* told(`${world.state}/runs/${branched}`);
        yield* arrival(mark, (tasks) => {
          const card = cardOf(tasks, branched);
          return card._tag === "Some" && card.value.checks?.state === "unchecked";
        });
        yield* equalsDisk;

        mark = seen.length;
        for (const one of yield* new Herdr(env).agentList().pipe(Effect.orDie)) {
          yield* core.report(one.name, "blocked");
        }
        yield* arrival(mark, (tasks) => {
          const card = cardOf(tasks, agent);
          return card._tag === "Some" && card.value.agents[0]?.status === "blocked";
        });
        yield* equalsDisk;

        const runDir = `${world.state}/runs/${files}`;
        mark = seen.length;
        let changed = changedFrom(files);
        yield* exec(["mkdir", "-p", `${runDir}/plan/issues`]);
        yield* exec([
          "cp",
          `${world.install}/user/workflows/notes.md`,
          `${runDir}/plan/issues/01-next.md`,
        ]);
        yield* told(`${runDir}/plan/issues/01-next.md`);
        yield* arrival(mark, changed);
        yield* equalsDisk;

        const kept = `${world.home}/kept-run`;
        mark = seen.length;
        changed = changedFrom(files);
        yield* exec(["mv", runDir, kept]);
        yield* told(runDir);
        yield* arrival(mark, changed);
        yield* equalsDisk;

        mark = seen.length;
        changed = changedFrom(files);
        yield* exec(["cp", "-r", kept, runDir]);
        yield* told(runDir);
        yield* arrival(mark, changed);
        yield* equalsDisk;

        const heldNow = client.runs({ _tag: "live" }).pipe(
          Effect.orDie,
          Effect.map(
            (views) =>
              factsOfView(
                env.stateDir,
                Option.getOrThrow(Arr.findFirst(views, (view) => view.runId === agent)),
              ).held,
          ),
        );
        expect(yield* heldNow).toBe(false);
        const other = yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie);
        yield* other
          .control({ runId: agent, control: "hold", set: true, request: "hold-then-read" })
          .pipe(Effect.orDie);
        expect(yield* heldNow).toBe(true);
        yield* door
          .control({ runId: agent, control: "hold", set: false, request: "release-then-read" })
          .pipe(Effect.orDie);
        expect(yield* heldNow).toBe(false);
      }).pipe(Effect.provide(recordsAt(world.state))),
    [
      "plain.workflow.ts",
      "targeted.workflow.ts",
      "agent.workflow.ts",
      "checks-branch.workflow.ts",
      "notes.md",
    ],
  ));

test("a write the running host makes is read by the door's next read of a Live Run's record", () =>
  proves(
    "collie-run-model-door-",
    (world) =>
      Effect.gen(function* () {
        const ok = (args: ReadonlyArray<string>) =>
          collie(world, args).pipe(
            Effect.tap(({ envelope }) => Effect.sync(() => expect(envelope.ok).toBe(true))),
          );
        const { envelope } = yield* ok([
          "run",
          "start",
          "plain",
          "--input",
          "note=hi",
          "--goal",
          "first",
        ]);
        const { runId } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ runId: Schema.String }),
        )(envelope.data);
        yield* ok(["run", "wait", runId]);
        const door = yield* frontDoor(socketOf(world.state));
        const goal = door.runDetail({ runId, tail: false, pages: 1, refreshMr: false }).pipe(
          Stream.runHead,
          Effect.map((head) =>
            head._tag === "Some" && head.value !== null && !("_tag" in head.value)
              ? (head.value.intent?.goal ?? null)
              : null,
          ),
          Effect.timeout("30 seconds"),
        );
        expect(yield* goal).toBe("first");
        expect(yield* goal).toBe("first");
        yield* ok(["run", "intent", "set-goal", runId, "second"]);
        expect(yield* goal).toBe("second");
      }).pipe(Effect.orDie),
    ["plain.workflow.ts"],
  ));

test("a decision answered through the door is read by the very next read of the Run's view", () =>
  proves(
    "collie-run-model-asked-",
    (world) =>
      Effect.gen(function* () {
        const { envelope } = yield* collie(world, [
          "run",
          "start",
          "waits-here",
          "--input",
          "work=decide",
        ]);
        expect(envelope.ok).toBe(true);
        const { runId } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ runId: Schema.String }),
        )(envelope.data);
        const client = yield* connect(world.state);
        const answers = client
          .run({ runId })
          .pipe(
            Effect.map((view) => Arr.map(view?.waiting ?? [], (one) => [one.name, one.answer])),
          );
        yield* until(
          () => answers,
          (seen) => seen.length > 0,
        );
        expect(yield* answers).toEqual([["go", null]]);
        expect(yield* answers).toEqual([["go", null]]);
        const door = yield* frontDoor(socketOf(world.state));
        yield* door.answer({ runId, decision: "go", value: "yes", request: "answer-go" });
        expect(yield* answers).toEqual([["go", "yes"]]);
      }).pipe(Effect.orDie),
    ["waits-here.workflow.ts"],
  ));

test("a launch the engine records is read by the door's very next read of a Live Run's flow", () =>
  proves(
    "collie-run-model-launch-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          `${world.home}/outputs.json`,
          '[{"verdict":"built"},{"verdict":"checked"}]',
        );
        const { envelope } = yield* collie(world, [
          "run",
          "start",
          "attended",
          "--input",
          "work=launch",
        ]);
        expect(envelope.ok).toBe(true);
        const { runId } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ runId: Schema.String }),
        )(envelope.data);
        const host = yield* connect(world.state);
        yield* until(
          () => host.run({ runId }),
          (view) => Arr.some(view?.waiting ?? [], (one) => one.answer === null),
        );
        const launched = Effect.map(host.launches({ run: runId }), (all) =>
          Arr.sort(
            Arr.map(all, (one) => one.agent),
            Order.String,
          ),
        );
        const door = yield* frontDoor(socketOf(world.state));
        const agentsShown = door.runDetail({ runId, tail: false, pages: 1, refreshMr: false }).pipe(
          Stream.runHead,
          Effect.map((head) =>
            head._tag === "Some" && head.value !== null && !("_tag" in head.value)
              ? Arr.sort(
                  Arr.flatMap(head.value.flow?.lanes ?? [], (lane) =>
                    Arr.flatMap(lane.nodes, (node) => (node.agent == null ? [] : [node.agent])),
                  ),
                  Order.String,
                )
              : null,
          ),
          Effect.timeout("30 seconds"),
        );
        const built = yield* launched;
        expect(built).toHaveLength(1);
        expect(yield* agentsShown).toEqual(built);
        expect(yield* agentsShown).toEqual(built);
        yield* door.answer({ runId, decision: "go", value: "yes", request: "answer-go" });
        const both = yield* until(
          () => launched,
          (agents) => agents.length === 2,
        );
        expect(yield* agentsShown).toEqual(both);
      }).pipe(Effect.orDie),
    ["attended.workflow.ts"],
  ));
