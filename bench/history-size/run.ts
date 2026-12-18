import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { Deferred, Effect, Fiber, Option, Order, Schedule, Schema, Stream, Tuple } from "effect";
import * as Arr from "effect/Array";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { connect, frontDoor, socketOf } from "../../src/host";
import { parseJson, stringifyJson } from "../../src/json";
import { runEffect } from "../../test/support/effect";
import { serveFakeHc } from "../../test/support/fake-hc";
import type { Held } from "../../test/support/fake-hc";
import { stopHost } from "../../test/support/host";
import { buildTimes, countsIn } from "../../src/costs";
import type { Dump } from "../../src/costs";
import { measuring, refusal, userStateDir } from "../record-open/guards";
import { boardNow, followed, mismatches } from "./seed";
import type { Expected, Seeded } from "./seed";
import { enter, keptOf, liveOf, waitFilled, worldOf } from "./world";

const WORKLOAD_MS = Number(Bun.env.COLLIE_BENCH_WORKLOAD_MS ?? 12_000);
const QUIET_MS = Number(Bun.env.COLLIE_BENCH_QUIET_MS ?? 5000);
const SETTLE_MS = Math.min(5000, Math.round(WORKLOAD_MS / 3));
const atMs = (ms: number) => Math.round((ms / 55_000) * Math.max(1000, WORKLOAD_MS - SETTLE_MS));

const { values } = parseArgs({ args: Bun.argv.slice(2), options: { history: { type: "string" } } });
const history = Number(values.history);
const kept = keptOf(history);
if (!Number.isInteger(history) || !existsSync(`${kept}/manifest.json`)) {
  console.error(
    `history-size: no fixture for --history ${values.history}; run bench/history-size/prepare.ts ${values.history} first`,
  );
  process.exit(2);
}
const world = worldOf(liveOf(history));
const manifest: Seeded & { readonly history: number; readonly terminals: ReadonlyArray<Held> } =
  parseJson(Schema.Unknown, readFileSync(`${kept}/manifest.json`, "utf8"));

const ticksPerSecond = Number(Bun.spawnSync(["getconf", "CLK_TCK"]).stdout.toString());
const cpuMs = (pid: number) => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // WARNING: /proc stat fields 14 and 15 are utime and stime, here at 11 and 12.
  return ((Number(fields[11]) + Number(fields[12])) * 1000) / ticksPerSecond;
};
const rssKb = (pid: number) =>
  Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
const nearest = (samples: ReadonlyArray<number>, q: number) =>
  [...samples].sort((a, b) => a - b)[Math.max(0, Math.ceil(q * samples.length) - 1)] ?? 0;
const hostPid = () => {
  const found = [
    ...readFileSync(`${world.state}/host.log`, "utf8").matchAll(/host started, pid (\d+)/g),
  ].at(-1);
  if (found === undefined) {
    throw new Error("the host logged no pid");
  }
  return Number(found[1]);
};

const costsFile = `${world.live}/costs.json`;
const builtSince = (pid: number) =>
  Effect.gen(function* () {
    rmSync(costsFile, { force: true });
    process.kill(pid, "SIGUSR2");
    while (!existsSync(costsFile)) {
      yield* Effect.sleep("20 millis");
    }
    const read: Dump = parseJson(
      Schema.Struct({
        at: Schema.Finite,
        builds: Schema.Array(
          Schema.Struct({ began: Schema.Finite, ended: Schema.optional(Schema.Finite) }),
        ),
      }),
      readFileSync(costsFile, "utf8"),
    );
    return read;
  }).pipe(Effect.timeout("30 seconds"));

const say = (line: string) => Effect.sync(() => console.error(line));

type Door = Effect.Success<ReturnType<typeof frontDoor>>;
const RECONNECT = Schedule.spaced("1 second");

const RECONNECTS = 60;

const sample = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const core = yield* serveFakeHc(
    world.core,
    `${world.live}/core-calls.jsonl`,
    yield* Effect.scope,
    world.queue,
  );
  core.adopt(manifest.terminals);
  yield* Effect.addFinalizer(() => stopHost(world.state));
  const errors: Array<string> = [];
  const lost: Array<string> = [];
  const following = <E>(who: string, read: (door: Door) => Effect.Effect<void, E>) =>
    Effect.forkScoped(
      Effect.scoped(Effect.flatMap(frontDoor(socketOf(world.state)), read)).pipe(
        Effect.tapCause((cause) => say(`${who} subscribes again after: ${String(cause)}`)),
        Effect.retry({ schedule: RECONNECT, times: RECONNECTS }),
        Effect.catchCause((cause) =>
          Effect.sync(() => void lost.push(`${who} gave up subscribing: ${String(cause)}`)),
        ),
      ),
    );
  // WARNING: a change that never reached the host leaves its board unknown, so that board is not compared.
  const unsure: Array<string> = [];
  const reaching = <A, E extends { readonly _tag: string }>(
    name: string,
    act: (client: Effect.Success<ReturnType<typeof connect>>) => Effect.Effect<A, E>,
  ) =>
    Effect.scoped(Effect.flatMap(connect(world.state), act)).pipe(
      Effect.retry({
        schedule: RECONNECT,
        times: RECONNECTS,
        while: (error) => error._tag === "RpcClientError" || error._tag === "HostUnavailable",
      }),
      Effect.tapError((error) =>
        error._tag === "RpcClientError" || error._tag === "HostUnavailable"
          ? Effect.sync(() => {
              unsure.push(name);
              lost.push(`${name} never reached the host: ${stringifyJson(error)}`);
            })
          : Effect.void,
      ),
    );
  const boardRead = (when: string) =>
    boardNow(world.state).pipe(
      Effect.retry({ schedule: RECONNECT, times: RECONNECTS }),
      Effect.tapCause((cause) =>
        Effect.sync(() => void lost.push(`the ${when} board was never read: ${String(cause)}`)),
      ),
      Effect.option,
    );

  const began = performance.now();
  const client = yield* connect(world.state);
  const board = yield* frontDoor(socketOf(world.state));
  const shown = yield* Deferred.make<void>();
  yield* following("the board", (door) =>
    Effect.flatMap(followed(door), (board) =>
      Stream.runForEach(board, (frame) =>
        frame._tag === "Snapshot" ? Deferred.succeed(shown, undefined) : Effect.void,
      ),
    ),
  );
  yield* Deferred.await(shown).pipe(Effect.timeout("10 minutes"));
  const firstBoardMs = Math.round(performance.now() - began);
  yield* waitFilled(world);
  yield* say(
    [...readFileSync(`${world.state}/host.log`, "utf8").matchAll(/the Run model holds .*/g)].at(
      -1,
    )?.[0] ?? "",
  );
  yield* following("Desktop", (desktop) =>
    Effect.andThen(
      desktop.declare({ frontDoor: "desktop" }),
      Effect.flatMap(followed(desktop), (board) =>
        Effect.all([Stream.runDrain(board), Stream.runDrain(desktop.toasts())], { concurrency: 2 }),
      ),
    ),
  );
  const seededWrong = Option.match(yield* boardRead("seeded"), {
    onNone: () => [],
    onSome: (tasks) => mismatches(manifest.live, tasks),
  });

  const pid = hostPid();
  const request = random.uuidV4();
  const report = (at: number, state: "idle" | "working") =>
    core.report(manifest.working[at]!.agent, state);
  const asked: Array<string> = [];
  const questioned = yield* Deferred.make<string>();
  const reachedStatus = (runId: string, status: string) =>
    Effect.scoped(Effect.flatMap(connect(world.state), (sent) => sent.run({ runId }))).pipe(
      Effect.flatMap((view) =>
        view?.status.status === status
          ? Effect.succeed(runId)
          : Effect.fail(`the asked Run is not ${status} yet`),
      ),
      Effect.retry({ schedule: Schedule.spaced("100 millis") }),
    );
  const finished = manifest.finished;
  const step = <A, E>(name: string, act: Effect.Effect<A, E>) =>
    act.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.sync(() => void errors.push(`${name}: ${String(cause)}`)),
      ),
    );
  const reads = Arr.map(Arr.range(0, 11), (at) =>
    Tuple.make(
      atMs(at * 5000),
      step(
        "run list and run show",
        Effect.all([
          client.runs({ task: null }),
          client.run({ runId: manifest.live[at % manifest.live.length]!.id }),
        ]),
      ),
    ),
  );
  const turns = Arr.flatMap(Arr.range(0, 5), (at) => [
    Tuple.make(atMs(2000 + at * 10_000), step("a turn ends", report(at % 5, "idle"))),
    Tuple.make(atMs(5000 + at * 10_000), step("a turn starts", report(at % 5, "working"))),
  ]);
  const workload = Arr.sort(
    [
      ...reads,
      ...turns,
      Tuple.make(
        atMs(15_000),
        step(
          "a question is asked",
          Effect.flatMap(request, (id) =>
            reaching("the question", (sent) =>
              sent.start({
                project: world.project,
                id: "bench-live",
                request: id,
                input: { on: "ask", mr: "" },
              }),
            ),
          ).pipe(
            Effect.tap(({ runId }) =>
              Effect.andThen(
                Effect.sync(() => void asked.push(runId)),
                Deferred.succeed(questioned, runId),
              ),
            ),
          ),
        ),
      ),
      Tuple.make(
        atMs(25_000),
        step(
          "the question is answered",
          Effect.suspend(() =>
            Deferred.await(questioned).pipe(
              Effect.flatMap((runId) => reachedStatus(runId, "suspended")),
              Effect.tap((runId) =>
                Effect.flatMap(request, (id) =>
                  reaching("the answer", (sent) =>
                    sent.answer({ runId, decision: null, value: "yes", request: id }),
                  ),
                ),
              ),
              Effect.flatMap((runId) => reachedStatus(runId, "complete")),
              Effect.timeout(Math.max(10_000, WORKLOAD_MS - (performance.now() - started))),
              Effect.tapError((error) =>
                Effect.sync(() => {
                  unsure.push("the answer");
                  lost.push(
                    `the question was not answered and settled within the workload: ${stringifyJson(error)}`,
                  );
                }),
              ),
            ),
          ),
        ),
      ),
      Tuple.make(
        atMs(30_000),
        step(
          "a check runs",
          client
            .verify({
              runId: finished[0]!,
              name: "bench-check",
              executable: "true",
              argv: [],
              expect: "pass",
            })
            .pipe(
              Stream.runCollect,
              Effect.flatMap((events) => {
                const ended = events.find((event) => event._tag === "Result");
                return ended?.verification.result === "pass" && ended.ran !== false
                  ? Effect.void
                  : Effect.fail(`the check did not run and pass: ${stringifyJson(ended ?? null)}`);
              }),
            ),
        ),
      ),
      Tuple.make(
        atMs(35_000),
        step(
          "a steer is delivered",
          Effect.flatMap(request, (id) =>
            reaching("the steer", (sent) =>
              sent.steer({ runId: manifest.working[1]!.run, text: "Carry on.", request: id }),
            ),
          ).pipe(
            Effect.flatMap((steered) =>
              steered.delivered
                ? Effect.void
                : Effect.fail(`the steer was not delivered: ${stringifyJson(steered)}`),
            ),
          ),
        ),
      ),
      Tuple.make(atMs(38_000), step("the steered turn starts", report(1, "working"))),
      Tuple.make(
        atMs(40_000),
        step(
          "a wrote notice",
          board.wrote({ paths: [`${world.state}/runs/${finished[1]}/log.txt`] }),
        ),
      ),
    ],
    Order.mapInput(Order.Number, ([at]: readonly [number, unknown]) => at),
  );

  const counts = countsIn(`${costsFile}.counts`);
  const cpuBefore = cpuMs(pid);
  const costsBefore = counts();
  const started = performance.now();
  const fibers: Array<Fiber.Fiber<void>> = [];
  for (const [at, act] of workload) {
    yield* Effect.sleep(Math.max(0, at - (performance.now() - started)));
    fibers.push(yield* Effect.forkScoped(act));
  }
  yield* Fiber.joinAll(fibers).pipe(Effect.timeout("30 seconds"));
  yield* boardRead("before quiet");
  // WARNING: keep a full settle window after late workload fibers before measuring quiet wake-ups.
  yield* Effect.sleep(Math.max(WORKLOAD_MS - (performance.now() - started), SETTLE_MS));
  const cpuWorked = cpuMs(pid);
  const costsWorked = counts();
  yield* say(`quiet for ${QUIET_MS / 1000} s`);
  yield* Effect.sleep(QUIET_MS);
  const quietTo = { cpu: cpuMs(pid), costs: counts() };
  const builds = buildTimes(yield* builtSince(pid), performance.now() - started);
  const ended = yield* boardRead("final");

  const after: ReadonlyArray<Expected> = [
    ...manifest.live,
    ...asked.map((id) => ({ id, section: "finished" as const, unseen: true, mr: null })),
  ];
  if (unsure.length > 0) {
    lost.push(`the final board is not compared: ${unsure.join(", ")} never reached the host`);
  }
  const endedWrong =
    unsure.length > 0
      ? []
      : Option.match(ended, {
          onNone: () => [],
          onSome: (tasks) => mismatches(after, tasks),
        });
  for (const id of asked) {
    const status = yield* client.run({ runId: id }).pipe(
      Effect.map((view) => view?.status.status ?? "not found"),
      Effect.catchCause((cause) => Effect.succeed(`unread: ${String(cause)}`)),
    );
    yield* say(`the asked Run ${id} is ${status}`);
  }
  yield* say(`board builds, ms: ${stringifyJson(builds)}`);
  for (const wrong of [...seededWrong, ...endedWrong, ...errors, ...lost]) {
    yield* say(wrong);
  }
  return {
    history: manifest.history,
    host_cpu_ms: Math.round(cpuWorked - cpuBefore),
    idle_cpu_ms: Math.round(quietTo.cpu - cpuWorked),
    builds: builds.length,
    build_p95_ms: Math.round(nearest(builds, 0.95)),
    build_p99_ms: Math.round(nearest(builds, 0.99)),
    first_board_ms: firstBoardMs,
    rows_read: costsWorked.rows_read - costsBefore.rows_read,
    derivations: costsWorked.derivations - costsBefore.derivations,
    // WARNING: from the host's start, so a History card its first board derived counts too.
    cards_derived: costsWorked.cards_derived,
    rss_kb: rssKb(pid),
    wakeups: quietTo.costs.wakeups - costsWorked.wakeups,
    board_mismatches: seededWrong.length + endedWrong.length,
    workload_errors: errors.length,
    harness_losses: lost.length,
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
const lock = `${userStateDir(homedir(), Bun.env)}/measurements/machine.lock`;
const numbers = await runEffect(
  measuring(
    lock,
    say,
    Effect.gen(function* () {
      rmSync(world.live, { recursive: true, force: true });
      const copied = Bun.spawnSync(["cp", "-a", kept, world.live], {
        stdio: ["ignore", "inherit", "inherit"],
      });
      if (copied.exitCode !== 0) {
        return yield* Effect.die(new Error("the fixture could not be copied"));
      }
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
if (numbers.workload_errors !== 0 || numbers.harness_losses !== 0) {
  process.exit(1);
}
