import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { expect, test } from "bun:test";
import { hostname } from "node:os";
import { Effect, Fiber, FileSystem, Order, Schema, Stream } from "effect";
import { runningChecks } from "../src/check-processes";
import { writeConfigValue } from "../src/config";
import { evidenceDir } from "../src/engine";
import { resetExecutors } from "../src/executors";
import type { TaskView } from "../src/board-model";
import { connect, frontDoor, socketOf } from "../src/host";
import { holdsBudgetOf, memoryWaitOf, waitLine } from "../src/memory-wait";
import { readVerifications } from "../src/verify";
import { VerifySpecSchema } from "../src/verify-spec";
import { FakeBin } from "./support/bin";
import { exec } from "./support/command";
import { root, stopHost, until } from "./support/host";
import { hostRecords, launchOf, registeredAt } from "./support/records";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const Shown = Schema.Struct({ memory: Schema.NullOr(Schema.String) });
const Ran = Schema.Struct({ ran: Schema.Boolean });
const Launched = Schema.fromJsonString(
  Schema.Struct({
    cmd: Schema.Literal("terminal.run"),
    params: Schema.Struct({
      name: Schema.String,
      env: Schema.Record(Schema.String, Schema.String),
    }),
  }),
);

const hostEnv = (set: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const before = Rec.fromEntries(Arr.map(Rec.keys(set), (key) => [key, Bun.env[key]] as const));
      Object.assign(Bun.env, set);
      resetExecutors();
      return before;
    }),
    (before) =>
      Effect.sync(() => {
        for (const [key, value] of Rec.toEntries(before)) {
          if (value === undefined) {
            delete Bun.env[key];
          } else {
            Bun.env[key] = value;
          }
        }
      }),
  );

const machineOf = (world: World, allowed: string | null) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const proc = `${world.home}/proc`;
    yield* fs.makeDirectory(`${proc}/self`, { recursive: true });
    yield* fs.writeFileString(
      `${proc}/meminfo`,
      `MemTotal: ${100 * 1_048_576} kB\nMemAvailable: ${50 * 1_048_576} kB\n`,
    );
    if (allowed !== null) {
      yield* fs.writeFileString(`${proc}/self/status`, `Cpus_allowed_list:\t${allowed}\n`);
    }
    return proc;
  }).pipe(Effect.orDie);

const systemd = (world: World, scopes: boolean) =>
  Effect.gen(function* () {
    const bin = yield* Effect.acquireRelease(FakeBin.make(`${world.home}/bin`), (made) =>
      made.restore(),
    );
    yield* bin.add(
      "systemd-run",
      scopes
        ? 'case "$1" in --version) echo "systemd 258"; exit 0;; esac\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\n[ "$#" -eq 0 ] && exit 0\nshift\nexec "$@"'
        : 'echo "Failed to connect to bus: No medium found" >&2; exit 1',
    );
    yield* bin.add("systemctl", "exit 0");
    yield* bin.add("busctl", "exit 0");
    return { COLLIE_SYSTEMD_RUN: `${world.home}/bin/systemd-run` };
  }).pipe(Effect.orDie);

const committed = (world: World, checks: ReadonlyArray<typeof VerifySpecSchema.Type>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${world.project}/.collie`, { recursive: true });
    yield* fs.writeFileString(
      `${world.project}/.collie/verify.json`,
      yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(VerifySpecSchema)))(checks),
    );
    for (const args of [
      ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A"],
      ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "checks"],
    ]) {
      yield* exec(["git", ...args], { cwd: world.project });
    }
  }).pipe(Effect.orDie);

test("Checks wait for CPU and a free slot, pausing only their agent's budget, while agents still launch", () =>
  proves(
    "collie-check-slot-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const held = (name: string) => `${world.home}/${name}`;
        for (const name of ["held-a", "held-b"]) {
          yield* fs.makeDirectory(held(name)).pipe(Effect.orDie);
          yield* Effect.addFinalizer(() =>
            fs.writeFileString(`${held(name)}/release`, "").pipe(Effect.ignore),
          );
        }
        yield* committed(
          world,
          Arr.map(["held-a", "held-b"], (name) => ({
            name,
            executable: `${root}test/fixtures/checks/held.sh`,
            argv: [held(name)],
            cwd: ".",
          })),
        );
        yield* writeConfigValue(world.config, "check_concurrency", 2).pipe(Effect.orDie);
        const proc = yield* machineOf(world, "0-23");
        const load = (one: number) =>
          fs.writeFileString(`${proc}/loadavg`, `${one} 4.5 3.2 1/100 200\n`).pipe(Effect.orDie);
        yield* load(36);
        yield* hostEnv({
          COLLIE_STATE_DIR: world.state,
          COLLIE_USER_DIR: world.config,
          COLLIE_PROC: proc,
          COLLIE_MEMORY_EVERY: "100 millis",
        });
        const client = yield* connect(world.state).pipe(Effect.orDie);
        const board = new Map<string, TaskView>();
        yield* (yield* frontDoor(socketOf(world.state)).pipe(Effect.orDie)).board().pipe(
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
              }
            }),
          ),
          Effect.forkScoped,
        );
        const cardOf = (run: string) =>
          Effect.sync(() =>
            Option.getOrUndefined(
              Arr.findFirst([...board.values()], (view) => view.runs.includes(run)),
            ),
          );
        const start = (id: string, input: Readonly<Record<string, string>>) =>
          client
            .start({
              project: world.project,
              id,
              request: `start-${id}-${Rec.values(input)[0]}`,
              input,
            })
            .pipe(Effect.orDie);
        const first = yield* start("checking", { check: "held-a", cwd: world.project });
        const waiting = yield* until(
          () =>
            Effect.all([
              cardOf(first.runId),
              fs.exists(`${held("held-a")}/starts`).pipe(Effect.orDie),
            ]),
          ([card, started]) => started || Str.includes("CPU")(card?.sentence ?? ""),
        );
        expect(waiting[0]?.sentence).toBe(`Waiting for CPU on ${hostname()}: load 36 on 24 cores.`);
        const log = yield* fs.readFileString(`${world.state}/agents/${first.runId}/agents.log`);
        expect(log).toContain(
          `gate: held-a: waiting for CPU on ${hostname()}: load 36 on 24 cores`,
        );
        const { runId } = yield* start("attended", { work: "it" });
        const launched = (yield* until(
          () => launchOf(world.state, runId, "build"),
          (one) => one !== undefined,
        ))!;
        // WARNING: held, so no reminder to write its Output starts a turn while its verify waits.
        yield* client
          .control({ runId, control: "hold", set: true, request: "hold-verify" })
          .pipe(Effect.orDie);
        expect(yield* hostRecords(world.state, runningChecks)).toHaveLength(0);
        expect(yield* fs.exists(`${held("held-a")}/starts`)).toBe(false);
        yield* load(35.99);
        yield* start("checking", { check: "held-b", cwd: world.project });
        yield* until(
          () => hostRecords(world.state, runningChecks),
          (running) => running.length === 2,
        );
        const agent = Option.getOrUndefined(
          Arr.findFirst(yield* registeredAt(world.state), (entry) => entry.runId === runId),
        )!.agent;
        const asked = yield* Effect.forkChild(
          collie(
            world,
            ["verify", "--run", runId, "--cwd", world.project, "--name", "mine", "--", "/bin/true"],
            { COLLIE_AGENT: agent },
          ),
        );
        const wait = yield* until(
          () =>
            hostRecords(world.state, memoryWaitOf(runId)).pipe(Effect.orElseSucceed(() => null)),
          (one) => one !== null,
        );
        expect(waitLine(wait!)).toMatch(/^Waiting for a Check slot on .+: 2 running\.$/);
        const card = yield* until(
          () => cardOf(runId),
          (view) => Str.includes("Check slot")(view?.sentence ?? ""),
        );
        expect(card?.sentence).toBe(waitLine(wait!));
        expect(yield* hostRecords(world.state, holdsBudgetOf(runId, launched.agent))).toBe(true);
        const shown = yield* collie(world, ["run", "show", runId]);
        expect(
          (yield* Schema.decodeUnknownEffect(Shown)(shown.envelope.data).pipe(Effect.orDie)).memory,
        ).toBe(waitLine(wait!));

        const another = yield* start("attended", { work: "more" });
        yield* until(
          () => launchOf(world.state, another.runId, "build"),
          (one) => one !== undefined,
        );
        expect(
          yield* hostRecords(world.state, readVerifications(evidenceDir(world.state, runId))),
        ).toHaveLength(0);

        yield* fs.writeFileString(`${held("held-a")}/release`, "").pipe(Effect.orDie);
        const done = yield* Fiber.join(asked);
        expect(done.exit).toBe(0);
        expect(done.stderr).toMatch(/waiting for a Check slot on .+: 2 running/);
        expect(
          (yield* Schema.decodeUnknownEffect(Ran)(done.envelope.data).pipe(Effect.orDie)).ran,
        ).toBe(true);
        expect(yield* hostRecords(world.state, memoryWaitOf(runId))).toBeNull();
      }).pipe(Effect.ensuring(stopHost(world.state))),
    ["attended.workflow.ts", "checking.workflow.ts"],
  ));

test("a Check alone gets every effective core and the third of three a third, while each agent gets the cap share; both replace what the host inherited and what a role's profile sets", () =>
  proves(
    "collie-thread-budget-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const held = (name: string) => `${world.home}/${name}`;
        for (const name of ["held-a", "held-b"]) {
          yield* fs.makeDirectory(held(name)).pipe(Effect.orDie);
          yield* Effect.addFinalizer(() =>
            fs.writeFileString(`${held(name)}/release`, "").pipe(Effect.ignore),
          );
        }
        yield* committed(
          world,
          Arr.map(["held-a", "held-b"], (name) => ({
            name,
            executable: `${root}test/fixtures/checks/held.sh`,
            argv: [held(name)],
            cwd: ".",
          })),
        );
        yield* hostEnv({
          COLLIE_STATE_DIR: world.state,
          COLLIE_USER_DIR: world.config,
          COLLIE_PROC: yield* machineOf(world, "0-23"),
          COLLIE_MEMORY_EVERY: "100 millis",
          GOMAXPROCS: "64",
          ...(yield* systemd(world, true)),
        });
        yield* writeConfigValue(
          world.config,
          "agent_profile",
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
            "*": { env: { GOMAXPROCS: "64" } },
          }),
        ).pipe(Effect.orDie);
        const client = yield* connect(world.state).pipe(Effect.orDie);
        const start = (id: string, input: Readonly<Record<string, string>>) =>
          client
            .start({
              project: world.project,
              id,
              request: `start-${id}-${Rec.values(input)[0]}`,
              input,
            })
            .pipe(Effect.orDie);
        const budgetOf = (threads: string) =>
          Rec.fromEntries(
            Arr.map(
              ["GOMAXPROCS", "RAYON_NUM_THREADS", "UV_THREADPOOL_SIZE", "VITEST_MAX_WORKERS"],
              (name) => [name, threads] as const,
            ),
          );
        const agentEnvOf = (runId: string) =>
          Effect.gen(function* () {
            const launched = (yield* until(
              () => launchOf(world.state, runId, "build"),
              (one) => one !== undefined,
            ))!;
            const launches = Arr.getSomes(
              Arr.map(
                Str.split(yield* fs.readFileString(core.logPath).pipe(Effect.orDie), "\n"),
                (line) => Schema.decodeOption(Launched)(line),
              ),
            );
            return Option.getOrUndefined(
              Arr.findFirst(launches, (one) => one.params.name === launched.agent),
            )?.params.env;
          });
        const verifiedEnv = (runId: string, name: string) =>
          Effect.gen(function* () {
            const seen = `${world.home}/seen-${name}`;
            const ran = yield* collie(world, [
              "verify",
              "--run",
              runId,
              "--cwd",
              world.project,
              "--name",
              name,
              "--",
              "/bin/sh",
              "-c",
              `env > ${seen}`,
            ]);
            expect(ran.exit).toBe(0);
            const lines = Str.split(yield* fs.readFileString(seen).pipe(Effect.orDie), "\n");
            return Rec.fromEntries(
              Arr.map(Rec.keys(budgetOf("")), (variable) => [
                variable,
                Arr.filter(lines, Str.startsWith(`${variable}=`)),
              ]),
            );
          });
        const seenAs = (threads: string) =>
          Rec.map(budgetOf(threads), (value, variable) => [`${variable}=${value}`]);

        const { runId } = yield* start("attended", { work: "it" });
        expect(yield* agentEnvOf(runId)).toMatchObject(budgetOf("3"));
        expect(yield* verifiedEnv(runId, "alone")).toEqual(seenAs("24"));

        for (const [name, running] of [
          ["held-a", 1],
          ["held-b", 2],
        ] as const) {
          yield* start("checking", { check: name, cwd: world.project });
          yield* until(
            () => hostRecords(world.state, runningChecks),
            (rows) => rows.length === running,
          );
        }
        const rows = yield* hostRecords(world.state, runningChecks);
        expect(
          Arr.map(
            Arr.sort(
              rows,
              Order.mapInput(Order.String, (row: { readonly name: string }) => row.name),
            ),
            (row) => [row.name, row.threads],
          ),
        ).toEqual([
          ["held-a", 24],
          ["held-b", 12],
        ]);
        const another = yield* start("attended", { work: "more" });
        expect(yield* agentEnvOf(another.runId)).toMatchObject(budgetOf("3"));
        expect(yield* verifiedEnv(runId, "third")).toEqual(seenAs("8"));

        const meminfo = `${world.home}/proc/meminfo`;
        const plenty = yield* fs.readFileString(meminfo).pipe(Effect.orDie);
        yield* fs
          .writeFileString(
            meminfo,
            `MemTotal: ${100 * 1_048_576} kB\nMemAvailable: ${5 * 1_048_576} kB\n`,
          )
          .pipe(Effect.orDie);
        const short = yield* Effect.forkChild(verifiedEnv(runId, "short"));
        const wait = yield* until(
          () =>
            hostRecords(world.state, memoryWaitOf(runId)).pipe(Effect.orElseSucceed(() => null)),
          (one) => one !== null,
        );
        expect(waitLine(wait!)).toMatch(
          /^Waiting for memory on .+: 5\.0 of 100\.0 GB available\.$/,
        );
        yield* fs.writeFileString(meminfo, plenty).pipe(Effect.orDie);
        expect(yield* Fiber.join(short)).toEqual(seenAs("8"));
      }).pipe(Effect.ensuring(stopHost(world.state))),
    ["attended.workflow.ts", "checking.workflow.ts"],
  ));

test("where systemd cannot place work, a Check that runs alone keeps the cap share", () =>
  proves(
    "collie-thread-budget-unplaced-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const seen = `${world.home}/seen-env`;
        yield* committed(world, []);
        yield* hostEnv({
          COLLIE_STATE_DIR: world.state,
          COLLIE_USER_DIR: world.config,
          COLLIE_PROC: yield* machineOf(world, "0-23"),
          ...(yield* systemd(world, false)),
        });
        const client = yield* connect(world.state).pipe(Effect.orDie);
        const { runId } = yield* client
          .start({
            project: world.project,
            id: "attended",
            request: "start",
            input: { work: "it" },
          })
          .pipe(Effect.orDie);
        const ran = yield* collie(world, [
          "verify",
          "--run",
          runId,
          "--cwd",
          world.project,
          "--name",
          "alone",
          "--",
          "/bin/sh",
          "-c",
          `env > ${seen}`,
        ]);
        expect(ran.exit).toBe(0);
        const lines = Str.split(yield* fs.readFileString(seen).pipe(Effect.orDie), "\n");
        expect(Arr.filter(lines, Str.startsWith("GOMAXPROCS="))).toEqual(["GOMAXPROCS=3"]);
        expect(Arr.filter(lines, Str.startsWith("VITEST_MAX_WORKERS="))).toEqual([
          "VITEST_MAX_WORKERS=3",
        ]);
      }).pipe(Effect.ensuring(stopHost(world.state))),
    ["attended.workflow.ts"],
  ));

test("with check_concurrency at 1, a verify run after another has ended starts without waiting for a Check slot", () =>
  proves(
    "collie-check-slot-freed-",
    (world) =>
      Effect.gen(function* () {
        yield* committed(world, []);
        yield* writeConfigValue(world.config, "check_concurrency", 1).pipe(Effect.orDie);
        yield* hostEnv({
          COLLIE_STATE_DIR: world.state,
          COLLIE_USER_DIR: world.config,
          COLLIE_PROC: yield* machineOf(world, null),
        });
        const client = yield* connect(world.state).pipe(Effect.orDie);
        const { runId } = yield* client
          .start({
            project: world.project,
            id: "attended",
            request: "start",
            input: { work: "it" },
          })
          .pipe(Effect.orDie);
        for (const name of ["first", "second"]) {
          const ran = yield* collie(world, [
            "verify",
            "--run",
            runId,
            "--cwd",
            world.project,
            "--name",
            name,
            "--",
            "/bin/true",
          ]).pipe(Effect.timeout("10 seconds"), Effect.orDie);
          expect(ran.stderr).not.toContain("waiting for a Check slot");
          expect(
            (yield* Schema.decodeUnknownEffect(Ran)(ran.envelope.data).pipe(Effect.orDie)).ran,
          ).toBe(true);
        }
      }).pipe(Effect.ensuring(stopHost(world.state))),
    ["attended.workflow.ts"],
  ));
