import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { Effect, Fiber, Option, Schedule, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { connect, frontDoor, socketOf } from "../../src/host";
import type { HostClient } from "../../src/host";
import { parseJson, stringifyJson } from "../../src/json";
import { controlDir } from "../../src/compaction";
import { recordClaudeEvent } from "../../src/compactors";
import { MOVED_FACTS, buildTimes, countsIn, syncTimes } from "../../src/costs";
import type { PlatformServices } from "../../src/platform";
import type { Dump } from "../../src/costs";
import { runEffect } from "../../test/support/effect";
import { serveFakeHc } from "../../test/support/fake-hc";
import { stopHost } from "../../test/support/host";
import { measuring, refusal, userStateDir } from "../record-open/guards";
import { boardNow, cloneHistory, followed, mismatches } from "../history-size/seed";
import type { Expected } from "../history-size/seed";
import { builtBinary, enter, make, root, waitFilled, worldOf } from "../history-size/world";
import { unobserved } from "./gate";

const WORKLOAD_MS = 60_000;
const SPREAD_MS = 10_000;
const HISTORY = 20;
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { live: { type: "string" }, profile: { type: "string" } },
});
const live = Number(values.live);
if (!Number.isInteger(live) || live < 1) {
  console.error(`live-runs: --live takes a whole number of live Tasks, not ${values.live}`);
  process.exit(2);
}
builtBinary();
const world = worldOf(`${tmpdir()}/clr-${Bun.hash(root).toString(16).slice(0, 8)}-${live}`);
const costsFile = `${world.live}/costs.json`;

const ticksPerSecond = Number(Bun.spawnSync(["getconf", "CLK_TCK"]).stdout.toString());
const cpuMs = (pid: number) => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // WARNING: /proc stat fields 14 and 15 are utime and stime, here at 11 and 12.
  return ((Number(fields[11]) + Number(fields[12])) * 1000) / ticksPerSecond;
};
const nearest = (samples: ReadonlyArray<number>, q: number) =>
  [...samples].sort((a, b) => a - b)[Math.max(0, Math.ceil(q * samples.length) - 1)] ?? Number.NaN;
const hostPid = () => {
  const found = [
    ...readFileSync(`${world.state}/host.log`, "utf8").matchAll(/host started, pid (\d+)/g),
  ].at(-1);
  if (found === undefined) {
    throw new Error("the host logged no pid");
  }
  return Number(found[1]);
};
const git = (cwd: string, argv: ReadonlyArray<string>) => {
  const ran = Bun.spawnSync(
    ["git", "-c", "user.email=bench@example.invalid", "-c", "user.name=bench", ...argv],
    { cwd, stdio: ["ignore", "ignore", "pipe"] },
  );
  if (ran.exitCode !== 0) {
    throw new Error(`git ${argv.join(" ")} failed: ${ran.stderr.toString()}`);
  }
};

const Builds = Schema.Array(
  Schema.Struct({ began: Schema.Finite, ended: Schema.optional(Schema.Finite) }),
);
const builtSince = (pid: number) =>
  Effect.gen(function* () {
    rmSync(costsFile, { force: true });
    process.kill(pid, "SIGUSR2");
    yield* Effect.try(() => readFileSync(costsFile, "utf8")).pipe(
      Effect.retry(Schedule.spaced("20 millis")),
    );
    const read: Dump = parseJson(
      Schema.Struct({
        at: Schema.Finite,
        builds: Builds,
        syncs: Schema.Array(Schema.Struct({ ended: Schema.Finite, ms: Schema.Finite })),
      }),
      readFileSync(costsFile, "utf8"),
    );
    return read;
  }).pipe(Effect.timeout("30 seconds"));

const say = (line: string) => Effect.sync(() => console.error(line));
const until = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean) =>
  read.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("50 millis") }),
    Effect.timeout("3 minutes"),
  );

const QUESTIONS = [
  {
    question: "Which way?",
    header: "Way",
    options: [
      { label: "first (Recommended)", description: "the usual" },
      { label: "second", description: "the other" },
      { label: "third", description: "neither" },
    ],
    multiSelect: false,
  },
];
const asking = (id: string) =>
  stringifyJson({
    session_id: "bench",
    hook_event_name: "PreToolUse",
    tool_name: "AskUserQuestion",
    tool_use_id: id,
    tool_input: { questions: QUESTIONS },
  });

interface Task {
  readonly run: string;
  readonly tree: string;
  readonly agents: readonly [string, string];
}

const seeded = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const core = yield* serveFakeHc(
    world.core,
    `${world.live}/core-calls.jsonl`,
    yield* Effect.scope,
    world.queue,
  );
  yield* Effect.addFinalizer(() => stopHost(world.state));
  writeFileSync(
    world.queue,
    stringifyJson(Array.from({ length: 5000 }, () => ({ writes: [], output: null, owed: true }))),
  );
  const start = (client: HostClient, project: string, on: "pair" | "done") =>
    Effect.flatMap(random.uuidV4(), (request) =>
      client.start({ project, id: "bench-pair", request, input: { on } }),
    ).pipe(Effect.map(({ runId }) => runId));
  const first = yield* connect(world.state);
  const history = yield* Effect.forEach([0, 1], () => start(first, world.project, "done"), {
    concurrency: "unbounded",
  });
  yield* Effect.forEach(
    history,
    (runId) => until(first.run({ runId }), (view) => view?.status.status === "complete"),
    { discard: true },
  );
  yield* stopHost(world.state);
  cloneHistory(world.state, history, HISTORY, -MONTH_MS);
  rmSync(`${world.state}/host.log`, { force: true });
  const client = yield* connect(world.state);
  yield* waitFilled(world);
  const runs = yield* Effect.forEach(
    Arr.range(1, live),
    (at) => {
      const tree = `${world.live}/trees/t${at}`;
      git(world.project, ["worktree", "add", "-q", "-b", `live-${at}`, tree]);
      return Effect.map(start(client, tree, "pair"), (run) => ({ run, tree }));
    },
    { concurrency: "unbounded" },
  );
  const tasks = yield* until(boardNow(world.state), (now) =>
    runs.every(({ run }) => (now.find((task) => task.id === run)?.agents.length ?? 0) === 2),
  );
  const held: ReadonlyArray<Task> = runs.map(({ run, tree }) => {
    const [one, other] = tasks.find((task) => task.id === run)!.agents;
    return { run, tree, agents: [one!.name, other!.name] };
  });
  for (const task of held) {
    for (const agent of task.agents) {
      yield* core.report(agent, "working");
    }
  }
  return { core, client, held };
});

const TOGETHER = 6;
const ROUNDS = 3;
const CONTROLLED = 3;
const STARTS = 3;
const RESUMED = 3;
const timed = <A, E, R>(into: Array<number>, act: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const began = performance.now();
    const value = yield* act;
    into.push(performance.now() - began);
    return value;
  });

const waited = (client: HostClient, held: ReadonlyArray<Task>) =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const taskRuns: Array<number> = [];
    const control: Array<number> = [];
    const start: Array<number> = [];
    const resume: Array<number> = [];
    const listings: Array<number> = [];
    const duringCleanup: Array<number> = [];
    const errors: Array<string> = [];
    const tried = <A, E>(name: string, act: Effect.Effect<A, E>) =>
      act.pipe(
        Effect.asVoid,
        Effect.timeout("3 minutes"),
        Effect.catchCause((cause) =>
          Effect.sync(() => void errors.push(`${name}: ${String(cause)}`)),
        ),
      );
    for (const _ of Arr.range(1, ROUNDS)) {
      yield* Effect.forEach(
        Arr.range(0, TOGETHER - 1),
        (at) =>
          tried(
            "taskRuns",
            timed(taskRuns, client.taskRuns({ task: held[at % held.length]!.run })),
          ),
        { concurrency: "unbounded", discard: true },
      );
    }
    for (const task of held.slice(0, CONTROLLED)) {
      for (const set of [true, false]) {
        const request = yield* random.uuidV4();
        yield* tried(
          set ? "hold" : "release",
          timed(control, client.control({ runId: task.run, control: "hold", set, request })),
        );
      }
    }
    for (const _ of Arr.range(1, STARTS)) {
      const request = yield* random.uuidV4();
      yield* tried(
        "start",
        timed(
          start,
          client.start({
            project: world.project,
            id: "bench-pair",
            request,
            input: { on: "done" },
          }),
        ),
      );
    }
    let listed = Number.POSITIVE_INFINITY;
    const listing = yield* Effect.forkScoped(
      tried(
        "cleanup listing",
        Effect.andThen(
          timed(listings, client.cleanup()),
          Effect.sync(() => {
            listed = performance.now();
          }),
        ),
      ),
    );
    yield* Effect.sleep("100 millis");
    const asked = performance.now();
    yield* tried(
      "taskRuns during a cleanup listing",
      timed(duringCleanup, client.taskRuns({ task: held[0]!.run })),
    );
    yield* Fiber.join(listing);
    if (listed < asked) {
      errors.push("the cleanup listing ended before taskRuns was asked during it");
    }
    yield* tried("cleanup listing", timed(listings, client.cleanup()));
    for (const task of held.slice(0, RESUMED)) {
      const stopped = yield* random.uuidV4();
      yield* tried(
        "stop",
        client.control({ runId: task.run, control: "stop", set: true, request: stopped }),
      );
      const request = yield* random.uuidV4();
      yield* tried("resume", timed(resume, client.resume({ runId: task.run, request })));
    }
    return { taskRuns, control, start, resume, listings, duringCleanup, errors };
  });

const PROFILE_MS = 20_000;
const profiled = (client: HostClient, held: ReadonlyArray<Task>, into: string) =>
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const task = held.at(-1)!;
    const phases = [
      [
        "task-runs",
        Effect.forEach(
          Arr.range(0, TOGETHER - 1),
          (at) => client.taskRuns({ task: held[at % held.length]!.run }),
          { concurrency: "unbounded", discard: true },
        ),
      ],
      [
        "control",
        Effect.forEach(
          [true, false],
          (set) =>
            Effect.flatMap(random.uuidV4(), (request) =>
              client.control({ runId: task.run, control: "hold", set, request }),
            ),
          { discard: true },
        ),
      ],
      [
        "start",
        Effect.flatMap(random.uuidV4(), (request) =>
          client.start({
            project: world.project,
            id: "bench-pair",
            request,
            input: { on: "done" },
          }),
        ),
      ],
      ["cleanup-listing", client.cleanup()],
      [
        "resume",
        Effect.andThen(
          Effect.flatMap(random.uuidV4(), (request) =>
            client.control({ runId: task.run, control: "stop", set: true, request }),
          ),
          Effect.flatMap(random.uuidV4(), (request) => client.resume({ runId: task.run, request })),
        ),
      ],
    ] as const;
    for (const [name, act] of phases) {
      const looped = Effect.forever(Effect.andThen(Effect.ignore(act), Effect.sleep("10 millis")));
      const profile = yield* Effect.race(client.profile({ forMs: PROFILE_MS, top: 30 }), looped);
      writeFileSync(`${into}/live${live}-${name}.json`, stringifyJson(profile, 2));
      yield* say(`profiled ${name}: ${profile.path}`);
    }
  });

const sample = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const { core, client, held } = yield* seeded;
  const expected: ReadonlyArray<Expected> = held.map(({ run }) => ({
    id: run,
    section: "working",
    unseen: false,
    mr: null,
  }));
  const errors: Array<string> = [];
  const services = yield* Effect.context<PlatformServices>();
  const step = <A, E>(name: string, act: Effect.Effect<A, E, PlatformServices>) =>
    act.pipe(
      Effect.provideContext(services),
      Effect.asVoid,
      Effect.timeout("90 seconds"),
      Effect.catchCause((cause) =>
        Effect.sync(() => void errors.push(`${name}: ${String(cause)}`)),
      ),
    );
  const following = <A, E>(
    read: (door: Effect.Success<ReturnType<typeof frontDoor>>) => Effect.Effect<A, E>,
  ) =>
    Effect.forkScoped(
      Effect.scoped(Effect.flatMap(frontDoor(socketOf(world.state)), read)).pipe(
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }),
        Effect.ignore,
      ),
    );
  yield* following((door) => Effect.flatMap(followed(door), Stream.runDrain));
  yield* following((desktop) =>
    Effect.andThen(
      desktop.declare({ frontDoor: "desktop" }),
      Effect.flatMap(followed(desktop), (board) =>
        Effect.all([Stream.runDrain(board), Stream.runDrain(desktop.toasts())], { concurrency: 2 }),
      ),
    ),
  );
  const seededWrong = mismatches(expected, yield* boardNow(world.state));

  const verifyFirst: Array<number> = [];
  const facesFirst: Array<number> = [];
  const askedAndAnswered = (task: Task, at: number) =>
    Effect.gen(function* () {
      const id = `bench-${at}`;
      yield* recordClaudeEvent(yield* controlDir(world.state, task.agents[0]), asking(id));
      const waiting = yield* until(
        client.run({ runId: task.run }),
        (view) => (view?.waiting.length ?? 0) > 0,
      );
      yield* client.answer({
        runId: task.run,
        decision: waiting!.waiting[0]!.name,
        value: "1",
        request: yield* random.uuidV4(),
      });
    });
  const checked = (task: Task) =>
    Effect.gen(function* () {
      const began = performance.now();
      let first: number | undefined;
      const events = yield* client
        .verify({
          runId: task.run,
          name: "bench-check",
          executable: "true",
          argv: [],
          cwd: task.tree,
          expect: "pass",
        })
        .pipe(
          Stream.tap(() =>
            Effect.sync(() => {
              first ??= performance.now() - began;
            }),
          ),
          Stream.runCollect,
        );
      if (first !== undefined) {
        verifyFirst.push(first);
      }
      const ended = events.find((event) => event._tag === "Result");
      return ended?.verification.result === "pass"
        ? yield* Effect.void
        : yield* Effect.fail(`the check did not pass: ${stringifyJson(ended ?? null)}`);
    });
  const facesOpened = Effect.scoped(
    Effect.gen(function* () {
      const began = performance.now();
      const door = yield* frontDoor(socketOf(world.state));
      yield* Stream.runHead(yield* followed(door));
      facesFirst.push(performance.now() - began);
    }),
  );
  const planned: Array<readonly [number, Effect.Effect<void>]> = [
    ...held.flatMap((task, at) => {
      const off = Math.round((at * SPREAD_MS) / held.length);
      return [
        [off + 2000, step("a turn ends", core.report(task.agents[0], "idle"))],
        [off + 4000, step("a turn starts", core.report(task.agents[0], "working"))],
        [off + 6000, step("a turn ends", core.report(task.agents[1], "idle"))],
        [off + 8000, step("a turn starts", core.report(task.agents[1], "working"))],
        [off + 12_000, step("a question is asked and answered", askedAndAnswered(task, at))],
        [off + 30_000, step("a check runs", checked(task))],
        [
          off + 40_000,
          step(
            "a commit",
            Effect.sync(() => git(task.tree, ["commit", "-q", "--allow-empty", "-m", "bench"])),
          ),
        ],
      ] satisfies Array<readonly [number, Effect.Effect<void>]>;
    }),
    [25_000, step("the board is opened", facesOpened)],
    [50_000, step("the board is opened", facesOpened)],
  ];
  const workload = planned.toSorted((one, other) => one[0] - other[0]);

  const pid = hostPid();
  const counts = countsIn(`${costsFile}.counts`);
  const cpuBefore = cpuMs(pid);
  const before = counts();
  const started = performance.now();
  const fibers: Array<Fiber.Fiber<void>> = [];
  for (const [at, act] of workload) {
    yield* Effect.sleep(Math.max(0, at - (performance.now() - started)));
    fibers.push(yield* Effect.forkScoped(act));
  }
  yield* Effect.sleep(Math.max(0, WORKLOAD_MS - (performance.now() - started)));
  yield* Fiber.joinAll(fibers);
  const cpuAfter = cpuMs(pid);
  const after = counts();
  const dump = yield* builtSince(pid);
  const window = performance.now() - started;
  const builds = buildTimes(dump, window);
  const syncs = syncTimes(dump, window);
  const endedWrong = Option.match(yield* Effect.option(boardNow(world.state)), {
    onNone: () => ["the final board could not be read"],
    onSome: (tasks) => mismatches(expected, tasks),
  });
  const facts = Arr.reduce(
    MOVED_FACTS,
    0,
    (sum, kind) => sum + after.moved_facts[kind] - before.moved_facts[kind],
  );
  const per = (n: number) => n / facts;
  const waits = yield* waited(client, held);
  errors.push(
    ...unobserved([
      ["moved fact", facts > 0 ? [facts] : []],
      ["board build", builds],
      ["Git sync round", syncs],
      ["board's first frame", facesFirst],
      ["verify's first value", verifyFirst],
      ["taskRuns answer", waits.taskRuns],
      ["control answer", waits.control],
      ["start answer", waits.start],
      ["resume answer", waits.resume],
      ["cleanup listing", waits.listings],
      ["taskRuns answer during a cleanup listing", waits.duringCleanup],
    ]),
    ...waits.errors,
  );
  yield* say(`waits, ms: ${stringifyJson(waits)}`);
  if (values.profile !== undefined) {
    mkdirSync(values.profile, { recursive: true });
    yield* profiled(client, held, values.profile).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => void errors.push(`profile: ${String(cause)}`)),
      ),
    );
  }
  yield* say(
    `moved facts: ${stringifyJson({ before: before.moved_facts, after: after.moved_facts })}`,
  );
  yield* say(`board builds, ms: ${stringifyJson(builds)}`);
  yield* say(`git sync rounds, ms: ${stringifyJson(syncs)}`);
  for (const wrong of [...seededWrong, ...endedWrong, ...errors]) {
    yield* say(wrong);
  }
  return {
    live,
    moved_facts: facts,
    files_read: after.files_read - before.files_read,
    commands_spawned: after.commands_spawned - before.commands_spawned,
    rows_read: after.rows_read - before.rows_read,
    derivations: after.derivations - before.derivations,
    files_read_per_fact: per(after.files_read - before.files_read),
    commands_per_fact: per(after.commands_spawned - before.commands_spawned),
    rows_per_fact: per(after.rows_read - before.rows_read),
    derivations_per_fact: per(after.derivations - before.derivations),
    host_cpu_ms_per_live_run: Math.round((cpuAfter - cpuBefore) / live),
    board_build_p50_ms: Math.round(nearest(builds, 0.5)),
    board_build_p90_ms: Math.round(nearest(builds, 0.9)),
    board_build_p99_ms: Math.round(nearest(builds, 0.99)),
    faces_first_ms: Math.round(nearest(facesFirst, 0.5)),
    verify_first_ms: Math.round(nearest(verifyFirst, 0.5)),
    git_sync_round_ms: Math.round(nearest(syncs, 0.9)),
    task_runs_p50_ms: Math.round(nearest(waits.taskRuns, 0.5)),
    task_runs_p90_ms: Math.round(nearest(waits.taskRuns, 0.9)),
    control_p50_ms: Math.round(nearest(waits.control, 0.5)),
    control_p90_ms: Math.round(nearest(waits.control, 0.9)),
    start_p50_ms: Math.round(nearest(waits.start, 0.5)),
    start_p90_ms: Math.round(nearest(waits.start, 0.9)),
    resume_p50_ms: Math.round(nearest(waits.resume, 0.5)),
    resume_p90_ms: Math.round(nearest(waits.resume, 0.9)),
    cleanup_listing_first_ms: Math.round(waits.listings[0] ?? Number.NaN),
    cleanup_listing_second_ms: Math.round(waits.listings[1] ?? Number.NaN),
    task_runs_during_cleanup_ms: Math.round(nearest(waits.duringCleanup, 0.5)),
    board_mismatches: seededWrong.length + endedWrong.length,
    workload_errors: errors.length,
  };
});

const refused = await runEffect(
  refusal(
    { state: world.state, socket: `${world.state}/host.sock` },
    { home: homedir(), env: Bun.env },
  ),
);
if (refused !== null) {
  console.error(refused);
  process.exit(2);
}
const numbers = await runEffect(
  measuring(
    `${userStateDir(homedir(), Bun.env)}/measurements/machine.lock`,
    say,
    Effect.gen(function* () {
      rmSync(world.live, { recursive: true, force: true });
      make(world);
      mkdirSync(world.user, { recursive: true });
      copyFileSync(
        `${root}bench/live-runs/workflows/bench-pair.workflow.ts`,
        `${world.user}/bench-pair.workflow.ts`,
      );
      git(world.project, ["commit", "-q", "--allow-empty", "-m", "start"]);
      enter(world, { COLLIE_COSTS_FILE: costsFile });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(world.live, { recursive: true, force: true })),
      );
      return yield* sample;
    }).pipe(Effect.timeout("20 minutes"), Effect.scoped, Effect.orDie),
  ),
);
console.error(stringifyJson(numbers, 2));
console.log(stringifyJson(numbers));
if (numbers.workload_errors !== 0) {
  process.exit(1);
}
