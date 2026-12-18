import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Clock, Effect, FileSystem, Layer, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import type { Scope } from "effect";
import type { PlatformServices } from "../src/platform";
import { Herdr } from "../src/herdr";
import { agentsLayer } from "../src/agents";
import { Registry, foundationLayer, registryLayer } from "../src/engine";
import type { HostServices } from "../src/engine";
import { Store } from "../src/store";
import { CardRows } from "../src/card-rows";
import { launchDir, recordLaunch } from "../src/launches";
import {
  AskedCall,
  QUESTIONS,
  questionsSince,
  recordClaudeEvent,
  writeEvent,
} from "../src/compactors";
import { tellHost } from "../src/tell-host";
import { isSettled } from "../src/lifecycle";
import { stopHost } from "./support/host";
import { connect } from "../src/host";
import { exec } from "./support/command";
import { proves } from "./support/world";
import { asking, encode, hostedOver, launchedRun, openOf } from "./agent-questions.test-utils";
import { controlDir } from "../src/compaction";
import { keepQueued } from "../src/delivery-queue";
import { costsTaken, countsNow } from "../src/costs";
import { MovedFacts, movedFactsLayer, tellAtGrace } from "../src/store-writes";
import { foregroundFileSystem } from "../src/foreground";
import { Rig } from "./support/recorder";
import { fastForward, runEffect as runLive } from "./support/effect";
import { installFakeSkills } from "./support/defs";
import { fixtures, until } from "./support/host";

const ROOT = new URL("../", import.meta.url).pathname;

let rig: Rig;

beforeEach(() =>
  runLive(
    Effect.gen(function* () {
      rig = yield* Rig.make();
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeDirectory(rig.projectDir, { recursive: true })),
      );
      yield* installFakeSkills(rig.root);
    }),
  ),
);

afterEach(() => runLive(rig.close()));

const env = () => rig.pluginEnv({ COLLIE_ROOT: ROOT });
const dir = () => env().stateDir;

const hosted = <A, E>(
  run: Effect.Effect<A, E, Registry | Store | HostServices | PlatformServices | Scope.Scope>,
) =>
  runLive(
    fastForward(
      Effect.andThen(rig.startCore(), run).pipe(
        Effect.provide(
          registryLayer(dir(), { placing: { herdr: new Herdr(env()), env: env() } }).pipe(
            Layer.provideMerge(
              agentsLayer({
                dir: dir(),
                env: env(),
                herdr: new Herdr(env()),
                harness: "claude",
                model: "opus",
                permissions: "auto",
                compactAtTokens: 0,
                pollMs: 20,
                collectMs: 60_000,
              }),
            ),
            Layer.provideMerge(foundationLayer({ dir: dir(), userDir: rig.userDir })),
          ),
        ),
        Effect.updateService(FileSystem.FileSystem, foregroundFileSystem),
        Effect.scoped,
        Effect.orDie,
      ),
    ),
  );

const liveRun = (request: string, agents: ReadonlyArray<string>, task: string | null = null) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    const { runId } = yield* registry.start({
      generation: yield* registry.load(`${fixtures}/asks.workflow.ts`),
      request,
      project: rig.projectDir,
      input: { goal: request },
      text: {},
      task,
    });
    yield* until(
      () => registry.view(runId),
      (view) => view?.status.status === "suspended" && view.waiting.length > 0,
    );
    for (const agent of agents) {
      yield* recordLaunch({
        agent,
        output: `${agent}.json`,
        reused: false,
        runId,
        operation: agent,
        role: agent,
        workflow: "asks",
        harness: "claude",
      });
    }
    return runId;
  });

const encodeCall = Schema.encodeEffect(Schema.fromJsonString(AskedCall));

const threeWays = (question: string, header: string) => [
  {
    question,
    header,
    options: [
      { label: "Postgres (Recommended)", description: "the one ops runs" },
      { label: "SQLite", description: "a file beside the app" },
      { label: "JSONL", description: "no migration" },
    ],
  },
];

const unannounced = (control: string, session: string, id: string, question: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(control, { recursive: true });
    const line = yield* encodeCall({
      at: yield* Clock.currentTimeMillis,
      session,
      id,
      questions: threeWays(question, id),
    });
    yield* fs.writeFileString(`${control}/${QUESTIONS}`, `${line}\n`, { flag: "a" });
  }).pipe(Effect.orDie);

const asks = (agent: string, id: string, question: string) =>
  Effect.flatMap(controlDir(dir(), agent), (control) => unannounced(control, agent, id, question));

const typed = (agent: string) =>
  Effect.gen(function* () {
    yield* recordClaudeEvent(
      yield* controlDir(dir(), agent),
      yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
        session_id: agent,
        hook_event_name: "UserPromptSubmit",
        prompt: `Over to you, ${agent}`,
      }),
    );
  }).pipe(Effect.orDie);

const filesRead = () => countsNow()?.files_read ?? Number.NaN;
const rowsRead = () => countsNow()?.rows_read ?? Number.NaN;

const tendedFor = (runId: string, question: string) =>
  Registry.pipe(
    Effect.flatMap((registry) => registry.view(runId)),
    Effect.map((view) =>
      Arr.some(view?.waiting ?? [], (one) => Str.includes(question)(one.prompt)),
    ),
  );

test("a moved fact for one agent reads that agent's files, and none of another Run's agents or queue", () =>
  hosted(
    Effect.gen(function* () {
      yield* costsTaken(`${rig.root}/costs`);
      const registry = yield* Registry;
      const a = yield* liveRun("a", ["a-1", "a-2"]);
      const tendA = Effect.gen(function* () {
        const before = { files: filesRead(), rows: rowsRead() };
        yield* registry.tendQuestions({ runs: [], agents: ["a-1"] });
        return { files: filesRead() - before.files, rows: rowsRead() - before.rows };
      });
      const askedA = (id: string, question: string) =>
        Effect.gen(function* () {
          yield* asks("a-1", id, question);
          const read = yield* tendA;
          expect(yield* tendedFor(a, question)).toBe(true);
          yield* tendA;
          return { read, again: (yield* tendA).rows };
        });
      yield* askedA("toolu_a0", "Which database first?");
      const alone = yield* askedA("toolu_a1", "Which database next?");

      const b = yield* liveRun("b", ["b-1", "b-2"]);
      const c = yield* liveRun("c", ["c-1", "c-2"]);
      for (const agent of ["b-1", "b-2"]) {
        yield* asks(agent, `toolu_${agent}`, `What does ${agent} ask?`);
        yield* typed(agent);
      }
      yield* keepQueued(launchDir(dir(), c), {
        runId: c,
        request: "queued-c",
        text: "for c-1 when it is free",
        agent: "c-1",
        result: null,
      }).pipe(Effect.orDie);
      yield* until(
        () => Effect.map(tendA, (read) => read.rows),
        (rows) => rows === alone.again,
      );
      const beside = yield* askedA("toolu_a2", "Which database last?");

      expect(beside.read.files).toBe(alone.read.files);
      expect(yield* tendedFor(b, "What does b-1 ask?")).toBe(false);
    }),
  ));

test("an agent's question file is read again only once it has grown", () =>
  runLive(
    Effect.gen(function* () {
      yield* costsTaken(`${rig.root}/costs`);
      const control = `${rig.root}/control`;
      const read = Effect.gen(function* () {
        const before = filesRead();
        const calls = yield* questionsSince(control, 0);
        return { files: filesRead() - before, ids: Arr.map(calls, (call) => call.id) };
      });
      yield* unannounced(control, "s-1", "toolu_1", "Which database?");
      expect(yield* read).toEqual({ files: 1, ids: ["toolu_1"] });
      expect(yield* read).toEqual({ files: 0, ids: ["toolu_1"] });

      yield* unannounced(control, "s-1", "toolu_2", "Which checks?");
      expect(yield* read).toEqual({ files: 1, ids: ["toolu_1", "toolu_2"] });
    }).pipe(Effect.updateService(FileSystem.FileSystem, foregroundFileSystem), Effect.scoped),
  ));

test("a question file that could not be read is read again on the next pass", () =>
  runLive(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const control = `${rig.root}/control`;
      yield* unannounced(control, "s-1", "toolu_1", "Which database?");
      yield* fs.chmod(`${control}/${QUESTIONS}`, 0o000).pipe(Effect.orDie);
      expect(yield* questionsSince(control, 0)).toEqual([]);
      yield* fs.chmod(`${control}/${QUESTIONS}`, 0o644).pipe(Effect.orDie);
      expect(Arr.map(yield* questionsSince(control, 0), (call) => call.id)).toEqual(["toolu_1"]);
    }).pipe(Effect.scoped),
  ));

test("Runs whose grace ends at the same moment are each told when it ends", () =>
  runLive(
    Effect.gen(function* () {
      const clock = yield* TestClock.make();
      const facts = yield* MovedFacts;
      const atGrace = tellAtGrace(facts);
      yield* Effect.provideService(
        Effect.andThen(atGrace({ at: 1000, runs: ["a"] }), atGrace({ at: 1000, runs: ["b"] })),
        Clock.Clock,
        clock,
      );
      yield* clock.adjust(1000);
      expect(Arr.sort((yield* facts.taken).runs, Str.Order)).toEqual(["a", "b"]);
    }).pipe(Effect.provide(movedFactsLayer), Effect.scoped),
  ));

const coreLog = (core: { readonly logPath: string }) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fs) => fs.readFileString(core.logPath)),
    Effect.orElseSucceed(() => ""),
  );

const openQuestions = (
  client: Effect.Success<ReturnType<typeof hostedOver>>["client"],
  runId: string,
) =>
  client.run({ runId }).pipe(
    Effect.orDie,
    Effect.map((view) =>
      Arr.filter(view?.waiting ?? [], (one) => one.answer === null && one.superseded === null),
    ),
  );

const quietFor = Effect.sleep("1 second");

const agentIdleOnBoard = (
  client: Effect.Success<ReturnType<typeof hostedOver>>["client"],
  runId: string,
  agent: string,
) =>
  client.board().pipe(
    Stream.filter((message) => {
      const tasks =
        message._tag === "Snapshot"
          ? message.tasks
          : message._tag === "Upsert"
            ? [message.task]
            : [];
      return Arr.some(
        tasks,
        (task) =>
          task.runs.includes(runId) &&
          Arr.some(task.agents, (one) => one.name === agent && one.status === "idle"),
      );
    }),
    Stream.runHead,
  );

test("a board change that names neither a Run nor its agent tends none of its questions and reads none of its queue", () =>
  proves(
    "collie-unnamed-change-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { client } = yield* hostedOver(world, core, [
          { verdict: "built" },
          { verdict: "built" },
        ]);
        const { runId, launched, dir: control } = yield* launchedRun(world, client);
        yield* until(
          () => client.run({ runId }).pipe(Effect.orDie),
          (one) => one !== null && isSettled(one),
        );
        yield* unannounced(control, "s-1", "toolu_quiet", "Which region, unannounced?");
        const runDir = launchDir(world.state, runId);
        yield* keepQueued(runDir, {
          runId,
          request: "queued-quiet",
          text: "Queued while nothing named this Run",
          agent: launched.agent,
          result: null,
        }).pipe(Effect.orDie);
        const queue = `${runDir}/delivery-queue.json`;
        yield* fs.chmod(queue, 0o000).pipe(Effect.orDie);
        const unread = Effect.map(
          fs.readFileString(`${runDir}/agents.log`).pipe(Effect.orElseSucceed(() => "")),
          Str.includes("Delivery queue could not be read"),
        );

        const { runId: other } = yield* client
          .start({ project: world.project, id: "told", request: "other", input: { work: "else" } })
          .pipe(Effect.orDie);
        yield* until(
          () => client.run({ runId: other }).pipe(Effect.orDie),
          (one) => one !== null && isSettled(one),
        );
        yield* client.board().pipe(
          Stream.filter((board) => Str.includes(other)(encode(board))),
          Stream.runHead,
        );
        yield* quietFor;
        expect(yield* unread).toBe(false);
        expect(yield* openQuestions(client, runId)).toEqual([]);

        yield* fs.chmod(queue, 0o644).pipe(Effect.orDie);
        yield* tellHost(world.state, [`${control}/${QUESTIONS}`], true);
        const open = yield* openOf(client, runId);
        expect(Arr.map(open, (one) => one.prompt)).toEqual([
          expect.stringContaining("Which region, unannounced?"),
        ]);
        yield* until(
          () => coreLog(core),
          (log) => Str.includes("Queued while nothing named this Run")(log),
        );
      }).pipe(Effect.ensuring(stopHost(world.state))),
    ["told.workflow.ts"],
  ));

test("a turn on an agent, with a message typed into its pane since it asked, sets its open question aside", () =>
  proves(
    "collie-typed-turn-",
    (world, core) =>
      Effect.gen(function* () {
        const { client } = yield* hostedOver(world, core, [{ verdict: "built" }]);
        const { runId, launched, dir: control } = yield* launchedRun(world, client);
        yield* until(
          () => client.run({ runId }).pipe(Effect.orDie),
          (one) => one !== null && isSettled(one),
        );
        yield* agentIdleOnBoard(client, runId, launched.agent);
        yield* recordClaudeEvent(
          control,
          asking("toolu_1", threeWays("Which region, before it was typed?", "Region")),
        ).pipe(Effect.orDie);
        const [asked] = yield* openOf(client, runId);
        expect(asked?.prompt).toContain("Which region, before it was typed?");
        yield* quietFor;

        yield* writeEvent(control, { session: "s-1", kind: "submit", reason: "external" }).pipe(
          Effect.orDie,
        );
        yield* quietFor;
        expect(Arr.map(yield* openQuestions(client, runId), (one) => one.prompt)).toEqual([
          expect.stringContaining("Which region, before it was typed?"),
        ]);
        yield* core.turnEnds(launched.agent);
        yield* until(
          () => openQuestions(client, runId),
          (open) => !Arr.some(open, (one) => one.name === asked?.name),
        );
      }).pipe(Effect.ensuring(stopHost(world.state))),
    ["told.workflow.ts"],
  ));

test("a hook's question reaches the host by its notice, and one the host could not be told of is tended at the next start", () =>
  proves(
    "collie-hook-notice-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { client } = yield* hostedOver(world, core, [{ verdict: "built" }]);
        const { runId, dir: control } = yield* launchedRun(world, client);
        yield* until(
          () => client.run({ runId }).pipe(Effect.orDie),
          (one) => one !== null && isSettled(one),
        );
        const hook = (stdin: string) =>
          exec([process.execPath, `${ROOT}src/main.ts`, "herdr", "compaction", control], {
            stdin: new TextEncoder().encode(stdin),
          });
        expect(
          (yield* hook(asking("toolu_1", threeWays("Which region, told?", "Region")))).exitCode,
        ).toBe(0);
        const told = yield* openOf(client, runId);
        expect(Arr.map(told, (one) => one.prompt)).toEqual([
          expect.stringContaining("Which region, told?"),
        ]);

        yield* fs.remove(`${world.state}/host.sock`).pipe(Effect.orDie);
        expect(
          (yield* hook(asking("toolu_2", threeWays("Which database, untold?", "Database"))))
            .exitCode,
        ).toBe(0);
        expect(Arr.map(yield* questionsSince(control, 0), (call) => call.id)).toContain("toolu_2");
        yield* quietFor;
        expect(
          Arr.some(yield* openQuestions(client, runId), (one) =>
            Str.includes("Which database, untold?")(one.prompt),
          ),
        ).toBe(false);

        yield* stopHost(world.state);
        const restarted = yield* connect(world.state).pipe(Effect.orDie);
        yield* until(
          () => openQuestions(restarted, runId),
          (open) => Arr.some(open, (one) => Str.includes("Which database, untold?")(one.prompt)),
        );
      }).pipe(Effect.ensuring(stopHost(world.state))),
    ["told.workflow.ts"],
  ));

for (const by of ["age", "hand"] as const) {
  test(`an agent of a ${by}-archived Task asking a harness question records it and unarchives the Task without reading unrelated Runs`, () =>
    hosted(
      Effect.gen(function* () {
        yield* costsTaken(`${rig.root}/costs`);
        const registry = yield* Registry;
        const store = yield* Store;
        const task = `task-archived-${by}`;
        const a = yield* liveRun(`archived-${by}`, ["a-1"], task);
        const archiveTask = (at: number) => {
          const entry = by === "hand" ? { task, at, by: "hand" as const } : { task, at };
          return CardRows.use((rows) => rows.write([], [], [entry]));
        };
        const tendA = Effect.gen(function* () {
          const before = { files: filesRead(), rows: rowsRead() };
          yield* registry.tendQuestions({ runs: [], agents: ["a-1"] });
          return { files: filesRead() - before.files, rows: rowsRead() - before.rows };
        });

        yield* asks("a-1", `toolu_a0_${by}`, "Warm question?");
        yield* tendA;
        yield* archiveTask(1000);
        expect(Arr.map(yield* store.runs, (row) => row.run)).toEqual([]);
        yield* asks("a-1", `toolu_a1_${by}`, "Alone after archive?");
        const alone = yield* tendA;
        expect(yield* tendedFor(a, "Alone after archive?")).toBe(true);
        expect(
          (yield* CardRows.use((rows) => rows.archiveOf([task]))).get(task)?.archived,
        ).toBeNull();
        yield* archiveTask(1500);
        yield* tendA;
        const idleAlone = (yield* tendA).rows;

        const b = yield* liveRun(`other-b-${by}`, ["b-1", "b-2"], `task-b-${by}`);
        const c = yield* liveRun(`other-c-${by}`, ["c-1", "c-2"], `task-c-${by}`);
        for (const agent of ["b-1", "b-2"]) {
          yield* asks(agent, `toolu_${agent}_${by}`, `Unrelated ${agent}?`);
          yield* typed(agent);
        }
        yield* keepQueued(launchDir(dir(), c), {
          runId: c,
          request: `queued-c-${by}`,
          text: "for c-1 when it is free",
          agent: "c-1",
          result: null,
        }).pipe(Effect.orDie);

        expect(Arr.map(yield* store.runs, (row) => row.run)).toEqual([b, c]);
        yield* until(
          () => Effect.map(tendA, (read) => read.rows),
          (rows) => rows === idleAlone,
        );

        yield* asks("a-1", `toolu_a2_${by}`, "Which database after archive?");
        const beside = yield* tendA;

        expect(yield* tendedFor(a, "Which database after archive?")).toBe(true);
        const card = (yield* CardRows.use((rows) => rows.archiveOf([task]))).get(task);
        expect(card?.archived).toBeNull();
        expect(Arr.map(yield* store.runs, (row) => row.run)).toContain(a);
        expect(beside.files).toBe(alone.files);
        expect(yield* tendedFor(b, "Unrelated b-1?")).toBe(false);
      }),
    ));
}
