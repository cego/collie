import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pipe as pipe_ } from "effect/Function";
import { expect } from "bun:test";
import { shardedTest } from "./support/sharded";
import type { Layer, Path, Scope } from "effect";
import {
  Clock,
  Config,
  ConfigProvider,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { connect, followVerify, outputOf, ownerOf, restartHost } from "../src/host";
import {
  CHECK_ID,
  CHECK_INSTALLATION,
  encodeCheckRecord,
  KILL_CEILING,
  runningChecks,
} from "../src/check-processes";
import type { CheckRecord } from "../src/check-processes";
import { evidenceDir } from "../src/engine";
import { restartHostAt } from "../src/lifecycle";
import { registerAgent } from "../src/registry";
import { signalProcess } from "../src/lock";
import { startedOf, stillRunning } from "../src/processes";
import { encodeVerifying, readVerifications, VERIFYING, verifyingOf } from "../src/verify";
import { VerifySpecSchema } from "../src/verify-spec";
import { exec, startDetached } from "./support/command";
import { fastForward, runEffect, suiteEnv } from "./support/effect";
import { stopHost, until } from "./support/host";
import { hostRecords, hostRunRecords, recordsAt } from "./support/records";
import { RUNNING_CHECK } from "../src/run-records";
import { Rig } from "./support/recorder";
import { stringifyJson } from "../src/json";

export const SHARES = 2;

export const register = (share: number) => {
  const test = shardedTest(share, SHARES);

  const root = new URL("../", import.meta.url).pathname;
  const fixtures = `${root}test/fixtures/workflows`;

  const starts = (command: ReadonlyArray<string>) =>
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        COLLIE_HOST: stringifyJson(command),
        COLLIE_HOST_STOP_GRACE: Bun.env.COLLIE_HOST_STOP_GRACE,
      }),
    );

  const collie = Effect.map(Config.option(Config.String("COLLIE_TEST_BINARY")), (binary) =>
    starts(Option.isSome(binary) ? [binary.value] : [process.execPath, `${root}src/main.ts`]),
  );

  const proves = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
    >,
    how?: Layer.Layer<never>,
  ) =>
    runEffect(
      Effect.gen(function* () {
        const starting = how ?? (yield* collie);
        return yield* effect.pipe(Effect.scoped, Effect.provide(starting));
      }),
    );

  const workspace = Effect.fn("HostTest.workspace")(function* (prefix: string) {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix });
    const wf = `${dir}/project/.collie/workflows`;
    yield* fs.makeDirectory(wf, { recursive: true });
    yield* fs.makeDirectory(`${dir}/state`, { recursive: true });
    for (const name of ["proof.workflow.ts", "stubborn.workflow.ts", "helper.ts", "notes.md"]) {
      yield* fs.copyFile(`${fixtures}/${name}`, `${wf}/${name}`);
    }
    return { wf, project: `${dir}/project`, state: `${dir}/state` };
  });

  test("a starting host clears the marker of a CI wait the host before it died during", () =>
    proves(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-host-ci-wait-");
        yield* hostRunRecords(() => state).setControl(
          VERIFYING,
          "run-ci",
          encodeVerifying({
            name: "check",
            executable: "bun",
            argv: ["test"],
            pass: "ci",
            round: null,
            revision: "abc",
            base: null,
            started: "2026-11-16T08:00:00.000Z",
            job: "test",
          }),
        );
        yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));
        yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.orDie);
        expect(yield* hostRecords(state, verifyingOf("run-ci"))).toBeNull();
      }),
    ));

  test("clients that start at the same moment converge on the one host that holds the lock", () =>
    proves(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-host-owner-");
        const identities = yield* Effect.all(
          Arr.map([1, 2, 3, 4], () =>
            Effect.scoped(
              connect(state).pipe(
                Effect.flatMap((client) => client.identity()),
                Effect.orDie,
              ),
            ),
          ),
          { concurrency: "unbounded" },
        );
        expect(new Set(Arr.map(identities, (who) => who.pid)).size).toBe(1);

        const owner = yield* ownerOf(state);
        expect(owner?.pid).toBe(identities[0]!.pid);
        yield* stopHost(state);
      }),
    ));

  test("a host started in a directory an update then deletes keeps answering from its state directory, without the launcher's LD_PRELOAD", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { state } = yield* workspace("collie-host-cwd-");
        const gone = `${state}/../bin`;
        const binary = yield* Config.option(Config.String("COLLIE_TEST_BINARY"));
        const host = Option.isSome(binary)
          ? [binary.value]
          : [process.execPath, `${root}src/main.ts`];
        const launcher = [
          "/bin/sh",
          "-c",
          'env > "$GONE.env" && mkdir -p "$GONE" && cd "$GONE" && exec "$@"',
          "sh",
          ...host,
        ];
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const was = Bun.env.LD_PRELOAD;
            Bun.env.LD_PRELOAD = "./libcef.so:./libvk_swiftshader.so";
            return was;
          }),
          (was) =>
            Effect.sync(() => {
              if (was === undefined) {
                delete Bun.env.LD_PRELOAD;
              } else {
                Bun.env.LD_PRELOAD = was;
              }
            }),
        );
        const who = yield* Effect.scoped(
          connect(state, { hostEnv: { GONE: gone } }).pipe(
            Effect.flatMap((client) => client.identity()),
          ),
        ).pipe(Effect.provide(starts(launcher)), Effect.orDie);
        yield* fs.remove(gone, { recursive: true });
        const after = yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.provide(starts(launcher)), Effect.orDie);
        expect(after.pid).toBe(who.pid);
        const given = yield* fs.readFileString(`${gone}.env`);
        expect(given).toContain(`GONE=${gone}`);
        expect(given).not.toContain("LD_PRELOAD");
        if (process.platform === "linux") {
          expect(yield* fs.readLink(`/proc/${who.pid}/cwd`)).toBe(yield* fs.realPath(state));
        }
        yield* stopHost(state);
      }).pipe(Effect.scoped),
    ));

  test("a host given its state directory relatively owns it where it was named", () =>
    proves(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { state } = yield* workspace("collie-host-relative-");
        const binary = yield* Config.option(Config.String("COLLIE_TEST_BINARY"));
        const [executable = "bun", ...prefix] = Option.isSome(binary)
          ? [binary.value]
          : [process.execPath, `${root}src/main.ts`];
        const host = yield* spawner.spawn(
          ChildProcess.make(executable, [...prefix, "host", "--dir", "state"], {
            cwd: `${state}/..`,
            env: { COLLIE_ROOT: root, COLLIE_TEST_ROOT: (yield* suiteEnv).COLLIE_TEST_ROOT },
            extendEnv: true,
            stdout: "ignore",
            stderr: "ignore",
          }),
        );
        const owner = yield* until(
          () => ownerOf(state),
          (owner) => owner !== null,
        );
        expect(owner?.pid).toBe(host.pid);
        yield* stopHost(state);
      }),
    ));

  test("a client that hangs up leaves its work, its registrations and the client watching it", () =>
    proves(
      Effect.gen(function* () {
        const { wf, project, state } = yield* workspace("collie-host-disconnect-");
        const watching = yield* connect(state).pipe(Effect.orDie);

        const started = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(state);
            const loaded = yield* client.load({ entry: `${wf}/proof.workflow.ts` });
            expect(loaded.registration).toBe("proof@1");
            return yield* client.start({
              project,
              id: "proof",
              request: "req-1",
              input: { note: "kept" },
            });
          }),
        ).pipe(Effect.orDie);
        expect(started.registration).toBe("proof@1");
        const runId = started.runId;

        const held = yield* watching.registrations().pipe(Effect.orDie);
        expect(held.live).toEqual(["proof@1"]);
        yield* until(
          () => watching.status({ runId }),
          (status) => status.status === "suspended",
        );
        yield* watching
          .answer({ runId, decision: "decision", value: "yes", request: "answer-yes" })
          .pipe(Effect.orDie);
        const done = yield* until(
          () => watching.status({ runId }),
          (status) => status.status === "complete",
        );
        expect(done).toEqual({ status: "complete", value: "note:kept=yes" });
        yield* stopHost(state);
      }),
    ));

  test("one request sent by four clients at once is one run, and changing it is refused", () =>
    proves(
      Effect.gen(function* () {
        const { project, state } = yield* workspace("collie-host-request-");
        const client = yield* connect(state).pipe(Effect.orDie);

        const admitted = yield* Effect.all(
          Arr.map([1, 2, 3, 4], () =>
            client.start({ project, id: "proof", request: "req-1", input: { note: "once" } }),
          ),
          { concurrency: "unbounded" },
        ).pipe(Effect.orDie);
        expect(new Set(Arr.map(admitted, (one) => one.runId)).size).toBe(1);
        expect(Arr.filter(admitted, (one) => one.fresh)).toHaveLength(1);

        const other = yield* client
          .start({ project, id: "proof", request: "req-2", input: { note: "once" } })
          .pipe(Effect.orDie);
        expect(other.runId).not.toBe(admitted[0]?.runId);
        expect(other.fresh).toBe(true);

        const refused = yield* client
          .start({ project, id: "proof", request: "req-1", input: { note: "changed" } })
          .pipe(Effect.flip, Effect.orDie);
        if (refused._tag !== "RequestConflict") {
          throw new Error(`started, or refused with ${refused._tag}`);
        }
        expect(refused.request).toBe("req-1");
        yield* stopHost(state);
      }),
    ));

  test("a decision pending when the host goes is still pending for the host that replaces it", () =>
    proves(
      Effect.gen(function* () {
        const { wf, project, state } = yield* workspace("collie-host-restart-");
        const first = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(state);
            yield* client.load({ entry: `${wf}/proof.workflow.ts` });
            const started = yield* client.start({
              project,
              id: "proof",
              request: "req-1",
              input: { note: "durable" },
            });
            yield* until(
              () => client.status({ runId: started.runId }),
              (status) => status.status === "suspended",
            );
            return { ...(yield* client.identity()), runId: started.runId };
          }),
        ).pipe(Effect.orDie);

        yield* stopHost(state);
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.exists(`${state}/host.sock`)).toBe(false);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(state);
            const second = yield* client.identity();
            expect(second.pid).not.toBe(first.pid);
            expect((yield* client.registrations()).live).toEqual(["proof@1"]);
            expect((yield* client.status({ runId: first.runId })).status).toBe("suspended");

            yield* client.answer({
              runId: first.runId,
              decision: "decision",
              value: "still here",
              request: "answer-still-here",
            });
            const done = yield* until(
              () => client.status({ runId: first.runId }),
              (status) => status.status === "complete",
            );
            expect(done).toEqual({ status: "complete", value: "note:durable=still here" });
          }),
        ).pipe(Effect.orDie);
        yield* stopHost(state);
      }),
    ));

  test("a restart with no host starts one, and one with a host replaces it while a parked and a pending Run carry on", () =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { wf, project, state } = yield* workspace("collie-host-restart-cmd-");
        const fresh = yield* restartHost(state).pipe(Effect.orDie);
        expect(fresh.before).toBeNull();
        expect((yield* ownerOf(state))?.pid).toBe(fresh.after.pid);

        const marker = `${state}/started`;
        const runs = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(state);
            yield* client.load({ entry: `${wf}/proof.workflow.ts` });
            const parked = yield* client.start({
              project,
              id: "proof",
              request: "req-parked",
              input: { note: "parked" },
            });
            const pending = yield* client.start({
              project,
              id: "stubborn",
              request: "req-pending",
              input: { marker },
            });
            yield* until(
              () => client.status({ runId: parked.runId }),
              (status) => status.status === "suspended",
            );
            return { parked: parked.runId, pending: pending.runId };
          }),
        ).pipe(Effect.orDie);
        yield* until(() => fs.exists(marker), Boolean);
        yield* fs.remove(marker);

        const restarted = yield* restartHost(state).pipe(Effect.orDie);
        expect(restarted.before).toEqual(fresh.after);
        expect(restarted.after.pid).not.toBe(fresh.after.pid);
        expect(yield* signalProcess(fresh.after.pid)).toBe(false);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(state);
            expect((yield* client.identity()).pid).toBe(restarted.after.pid);
            yield* until(() => fs.exists(marker), Boolean);
            expect((yield* client.status({ runId: runs.pending })).status).toBe("pending");
            expect((yield* client.status({ runId: runs.parked })).status).toBe("suspended");
            yield* client.answer({
              runId: runs.parked,
              decision: "decision",
              value: "after",
              request: "answer-after",
            });
            const done = yield* until(
              () => client.status({ runId: runs.parked }),
              (status) => status.status === "complete",
            );
            expect(done).toEqual({ status: "complete", value: "note:parked=after" });
          }),
        ).pipe(Effect.orDie);
        yield* stopHost(state);
      }),
    ));

  test("a Run stopped inside a Step enters no other after a restart, and goes on once resumed", () =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { wf, project, state } = yield* workspace("collie-host-restart-stopped-");
        yield* fs.copyFile(`${fixtures}/two-steps.workflow.ts`, `${wf}/two-steps.workflow.ts`);
        const dir = `${state}-steps`;
        yield* fs.makeDirectory(dir);
        const runId = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(state);
            const started = yield* client.start({
              project,
              id: "two-steps",
              request: "req-1",
              input: { dir },
            });
            yield* until(() => fs.exists(`${dir}/one`), Boolean);
            yield* client.control({
              runId: started.runId,
              control: "stop",
              set: true,
              request: "stop-1",
            });
            return started.runId;
          }),
        ).pipe(Effect.orDie);

        yield* restartHost(state).pipe(Effect.orDie);
        yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));
        yield* fs.writeFileString(`${dir}/open`, "");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(state);
            const parked = yield* until(
              () => client.status({ runId }),
              (status) => status.status !== "pending",
            );
            expect(parked.status).toBe("suspended");
            expect(yield* fs.exists(`${dir}/two`)).toBe(false);

            yield* client.resume({ runId, request: "resume-1" });
            yield* until(
              () => client.status({ runId }),
              (status) => status.status === "complete",
            );
            expect(yield* fs.exists(`${dir}/two`)).toBe(true);
          }),
        ).pipe(Effect.orDie);
      }),
    ));

  test("collie host restart replaces the host and says what it did", () =>
    runEffect(
      Effect.gen(function* () {
        const starting = yield* collie;
        const rig = yield* Effect.acquireRelease(Rig.make(), (rig) => Effect.orDie(rig.close()));
        const env = rig.pluginEnv();
        const old = yield* Effect.scoped(
          connect(env.stateDir).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.provide(starting), Effect.orDie);

        const restarted = yield* restartHostAt(env.stateDir).pipe(Effect.provide(starting));
        const owner = yield* ownerOf(env.stateDir);
        expect(owner?.pid).not.toBe(old.pid);
        expect(restarted.ok && restarted.human).toContain(`pid ${old.pid}`);
        expect(
          Arr.filter(yield* rig.calls(), (call) => pipe_(call.cmd, Str.startsWith("notification"))),
        ).toEqual([]);
        yield* stopHost(env.stateDir);
      }).pipe(Effect.scoped, Effect.orDie),
    ));

  test("what a spawned host writes to its stderr is kept in the state directory", () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { state } = yield* workspace("collie-host-output-");
        const binary = yield* Config.option(Config.String("COLLIE_TEST_BINARY"));
        const host = Option.isSome(binary)
          ? [binary.value]
          : [process.execPath, `${root}src/main.ts`];
        const noisy = ["/bin/sh", "-c", 'echo "said on stderr" >&2; exec "$@"', "sh", ...host];
        yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.provide(starts(noisy)), Effect.orDie);
        const kept = yield* fs.readFileString(outputOf(state));
        expect(kept).toContain("said on stderr");
        expect(kept).toContain("host started");
        yield* stopHost(state);
      }).pipe(Effect.scoped),
    ));

  test("a host told to stop while a step will not end is gone within seconds, and lets go", () =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { project, state } = yield* workspace("collie-host-stubborn-");
        const marker = `${state}/started`;
        const who = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(state);
            yield* client.start({ project, id: "stubborn", request: "req-1", input: { marker } });
            return yield* client.identity();
          }),
        ).pipe(Effect.orDie);
        yield* until(() => fs.exists(marker), Boolean);

        yield* signalProcess(who.pid, "SIGTERM");
        yield* until(
          () => signalProcess(who.pid),
          (alive) => !alive,
        );
        expect(yield* ownerOf(state)).toBeNull();
        const log = yield* fs.readFileString(`${state}/host.log`);
        expect(log).toContain("host started");
        expect(log).toContain("still stopping after");
      }),
    ));

  const outlivesAStubbornStep = (
    watch: string,
    end: (state: string) => Effect.Effect<void, never, FileSystem.FileSystem>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { project, state } = yield* workspace("collie-host-ends-");
      const marker = `${state}/started`;
      const who = yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* connect(state, { hostEnv: { COLLIE_HOST_WATCH_PID: watch } });
          yield* client.start({ project, id: "stubborn", request: "req-1", input: { marker } });
          return yield* client.identity();
        }),
      ).pipe(Effect.orDie);
      yield* Effect.addFinalizer(() => signalProcess(who.pid, "SIGKILL"));
      yield* until(() => fs.exists(marker), Boolean);

      const endedAt = yield* Clock.currentTimeMillis;
      yield* end(state);
      yield* until(
        () => signalProcess(who.pid),
        (alive) => !alive,
      );
      const took = Duration.millis((yield* Clock.currentTimeMillis) - endedAt);
      const log = yield* fs.readFileString(`${state}/host.log`);
      const grace = yield* Config.Duration("COLLIE_HOST_STOP_GRACE").pipe(
        Config.withDefault(Duration.millis(500)),
      );
      return { took, log, bound: Duration.sum(grace, Duration.seconds(5)) };
    });

  test("a host whose state directory is taken away while a step will not end is gone within its grace", () =>
    proves(
      Effect.gen(function* () {
        const { took, log, bound } = yield* outlivesAStubbornStep("", (state) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            // WARNING: rename, not delete: a recursive delete races the host's writes; its last lines land in an empty dir put back.
            yield* fs.rename(state, `${state}.gone`);
            yield* fs.makeDirectory(state);
          }).pipe(Effect.orDie),
        );
        expect(Duration.isLessThanOrEqualTo(took, bound)).toBe(true);
        expect(log).toContain("its lock is gone; stopping");
      }),
    ));

  const watchable = Effect.gen(function* () {
    const pid = yield* startDetached(["sleep", "60"]);
    yield* Effect.addFinalizer(() => signalProcess(pid, "SIGKILL"));
    const kill = Effect.gen(function* () {
      expect(yield* signalProcess(pid)).toBe(true);
      yield* signalProcess(pid, "SIGKILL");
    });
    return { pid, kill };
  });

  test.skipIf(process.platform !== "linux")(
    "a host whose watched process exits while a step will not end is gone within its grace",
    () =>
      proves(
        Effect.gen(function* () {
          const outlived = yield* watchable;
          const { took, log, bound } = yield* outlivesAStubbornStep(
            String(outlived.pid),
            () => outlived.kill,
          );
          expect(Duration.isLessThanOrEqualTo(took, bound)).toBe(true);
          expect(log).toContain("the process it watches has exited; stopping");
        }),
      ),
  );

  const heldCheck = `${root}test/fixtures/checks/held.sh`;

  const checksAt = (state: string) => hostRecords(state, runningChecks);

  const recordedChecks = (state: string, least: number) =>
    until(
      () => checksAt(state),
      (records) => records.length >= least,
    );

  const runsAHeldCheck = (watch: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { wf, project, state } = yield* workspace("collie-host-check-");
      yield* fs.copyFile(`${fixtures}/checking.workflow.ts`, `${wf}/checking.workflow.ts`);
      const notes = `${project}-notes`;
      yield* fs.makeDirectory(notes);
      yield* fs.writeFileString(
        `${project}/.collie/verify.json`,
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(VerifySpecSchema)))([
          { name: "held", executable: heldCheck, argv: [notes], cwd: "." },
        ]).pipe(Effect.orDie),
      );
      for (const args of [
        ["init", "-q"],
        ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A"],
        ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "first"],
      ]) {
        yield* exec(["git", ...args], { cwd: project });
      }

      const { who, runId } = yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* connect(state, { hostEnv: { COLLIE_HOST_WATCH_PID: watch } });
          const started = yield* client.start({
            project,
            id: "checking",
            request: "req-1",
            input: { check: "held", cwd: project },
          });
          return { who: yield* client.identity(), runId: started.runId };
        }),
      ).pipe(Effect.orDie);
      yield* Effect.addFinalizer(() => signalProcess(who.pid, "SIGKILL"));
      const pidIn = (file: string) =>
        until(
          () => fs.readFileString(`${notes}/${file}`).pipe(Effect.orElseSucceed(() => "")),
          (text) => Str.trim(text) !== "",
        ).pipe(Effect.map((text) => Number(Str.trim(text))));
      const check = yield* Effect.forEach(
        [yield* pidIn("starts"), yield* pidIn("children")],
        (pid) => Effect.map(startedOf(pid), (started) => ({ pid, started: started ?? "" })),
      );
      yield* recordedChecks(state, 1);
      yield* Effect.addFinalizer(() =>
        fs.writeFileString(`${notes}/release`, "").pipe(Effect.ignore),
      );
      return { state, runId, who, check, notes, project };
    });

  const endsWithAHeldCheck = <R>(
    watch: string,
    end: (host: { readonly state: string; readonly pid: number }) => Effect.Effect<void, never, R>,
  ) =>
    Effect.gen(function* () {
      const { state, runId, who, check, notes, project } = yield* runsAHeldCheck(watch);
      const began = yield* Clock.currentTimeMillis;
      yield* end({ state, pid: who.pid });
      yield* until(
        () => signalProcess(who.pid),
        (alive) => !alive,
      );
      const running = yield* Effect.forEach(check, stillRunning);
      const ended = running.includes(true)
        ? Option.none<Duration.Duration>()
        : Option.some(Duration.millis((yield* Clock.currentTimeMillis) - began));
      return { state, runId, running, ended, check, notes, project, host: who.pid };
    });

  const withinTheGrace = (ended: Option.Option<Duration.Duration>, seen = Duration.zero) =>
    Effect.gen(function* () {
      const grace = yield* Config.Duration("COLLIE_HOST_STOP_GRACE");
      const bound = Duration.sum(
        Duration.sum(grace, KILL_CEILING),
        Duration.sum(Duration.seconds(1), seen),
      );
      return Option.exists(ended, (took) => Duration.isLessThanOrEqualTo(took, bound));
    });

  test.skipIf(process.platform !== "linux")(
    "a host told to stop ends the check it is running, records nothing for it, and says so",
    () =>
      proves(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { state, runId, running, ended, notes, check } = yield* endsWithAHeldCheck(
            "",
            ({ pid }) => Effect.asVoid(signalProcess(pid, "SIGTERM")),
          );
          expect(yield* ownerOf(state)).toBeNull();
          expect(running).toEqual([false, false]);
          expect(yield* withinTheGrace(ended)).toBe(true);
          const recorded = yield* hostRecords(
            state,
            readVerifications(evidenceDir(state, runId)),
          ).pipe(Effect.orElseSucceed(() => []));
          expect(Arr.filter(recorded, (one) => one.name === "held")).toEqual([]);
          expect(yield* fs.readFileString(`${state}/host.log`)).toContain(
            `ended check held of ${runId}`,
          );

          yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));
          yield* Effect.scoped(
            connect(state).pipe(Effect.flatMap((client) => client.identity())),
          ).pipe(Effect.orDie);
          yield* until(
            () => notedIn(notes, "starts"),
            (pids) => pids.length === 2,
          );
          expect(yield* fs.readFileString(`${state}/host.log`)).not.toContain(
            `took over check held of ${runId}`,
          );
          expect(yield* Effect.forEach(check, stillRunning)).toEqual([false, false]);
          expect(yield* notedIn(notes, "overlaps")).toEqual([]);
          expect(yield* releasedOnce(state, runId, notes)).toHaveLength(1);
        }),
      ),
  );

  test.skipIf(process.platform !== "linux")(
    "a stop ends the check its Run is running, parks the Run, and a resume runs it again",
    () =>
      proves(
        Effect.gen(function* () {
          const { state, runId, check, notes } = yield* runsAHeldCheck("");
          yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));
          yield* Effect.scoped(
            Effect.gen(function* () {
              const client = yield* connect(state);
              yield* client.control({ runId, control: "stop", set: true, request: "stop-1" });
              yield* until(
                () => Effect.forEach(check, stillRunning),
                (running) => Arr.every(running, (alive) => !alive),
              );
              yield* until(
                () => client.status({ runId }),
                (status) => status.status === "suspended",
              );
              expect(yield* checksAt(state)).toEqual([]);
              expect(yield* hostRecords(state, verifyingOf(runId))).toBeNull();

              yield* client.resume({ runId, request: "resume-1" });
              yield* until(
                () => notedIn(notes, "starts"),
                (pids) => pids.length === 2,
              );
            }),
          ).pipe(Effect.orDie);
          expect(yield* releasedOnce(state, runId, notes)).toHaveLength(1);
        }),
      ),
  );

  test.skipIf(process.platform !== "linux")(
    "a stop ends the verify its agent is running, and says so to the agent",
    () =>
      proves(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { project, state } = yield* workspace("collie-host-agent-verify-");
          const notes = `${project}-notes`;
          yield* fs.makeDirectory(notes);
          yield* Effect.addFinalizer(() =>
            fs.writeFileString(`${notes}/release`, "").pipe(Effect.ignore),
          );
          yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));
          const client = yield* connect(state).pipe(Effect.orDie);
          const { runId } = yield* client
            .start({ project, id: "stubborn", request: "req-1", input: { marker: `${notes}/m` } })
            .pipe(Effect.orDie);
          yield* registerAgent(
            { session: null, workspaceId: null, cwd: project },
            {
              role: "implementer",
              agent: "build-1",
              paneId: "p-1",
              workspaceId: null,
              runId,
              workflow: "stubborn",
              at: "2026-10-26T00:00:00.000Z",
            },
          ).pipe(Effect.provide(recordsAt(state)));
          const agent = yield* connect(state).pipe(Effect.orDie);
          yield* agent
            .declare({ frontDoor: "agent", from: { agent: "build-1" } })
            .pipe(Effect.orDie);
          const verifying = yield* agent
            .verify({
              runId,
              name: "held",
              executable: heldCheck,
              argv: [notes],
              cwd: project,
              expect: "pass",
            })
            .pipe(Stream.runDrain, Effect.flip, Effect.forkScoped);
          const check = yield* Effect.forEach(["starts", "children"], (file) =>
            until(
              () => notedIn(notes, file),
              (pids) => pids.length === 1,
            ).pipe(
              Effect.map(([pid]) => Number(pid)),
              Effect.flatMap((pid) =>
                Effect.map(startedOf(pid), (started) => ({ pid, started: started ?? "" })),
              ),
            ),
          );

          yield* client
            .control({ runId, control: "stop", set: true, request: "stop-1" })
            .pipe(Effect.orDie);
          const refused = yield* Fiber.join(verifying).pipe(
            Effect.timeout("30 seconds"),
            Effect.orDie,
          );
          expect(refused.reason).toContain("stopped");
          expect(yield* Effect.forEach(check, stillRunning)).toEqual([false, false]);
          const recorded = yield* hostRecords(
            state,
            readVerifications(evidenceDir(state, runId)),
          ).pipe(Effect.orElseSucceed(() => []));
          expect(
            Arr.filter(recorded, (one) => one.name === "held" && one.result === "pass"),
          ).toEqual([]);
        }),
      ),
  );

  test.skipIf(process.platform !== "linux")(
    "a host whose directory is taken away, or whose watched process exits, ends its check",
    () =>
      proves(
        Effect.gen(function* () {
          const removed = yield* endsWithAHeldCheck("", ({ state }) =>
            FileSystem.FileSystem.pipe(
              Effect.flatMap((fs) =>
                fs.rename(state, `${state}.gone`).pipe(Effect.andThen(fs.makeDirectory(state))),
              ),
              Effect.orDie,
            ),
          );
          expect(removed.running).toEqual([false, false]);
          expect(yield* withinTheGrace(removed.ended, Duration.seconds(1))).toBe(true);
          const fs = yield* FileSystem.FileSystem;
          expect(yield* fs.readFileString(`${removed.state}/host.log`)).toContain(
            `ended check held of ${removed.runId}`,
          );
          yield* Effect.addFinalizer(() => stopHost(removed.state).pipe(Effect.ignore));
          yield* Effect.scoped(
            connect(removed.state).pipe(Effect.flatMap((client) => client.identity())),
          ).pipe(Effect.orDie);
          expect(yield* checksAt(removed.state)).toEqual([]);
          expect(yield* fs.readFileString(`${removed.state}/host.log`)).not.toContain("took over");
          expect(yield* notedIn(removed.notes, "starts")).toHaveLength(1);
          expect(yield* notedIn(removed.notes, "overlaps")).toEqual([]);
          expect(yield* fs.exists(`${removed.state}.gone/host.db`)).toBe(true);
          const written = yield* hostRecords(
            `${removed.state}.gone`,
            readVerifications(evidenceDir(`${removed.state}.gone`, removed.runId)),
          ).pipe(Effect.orDie);
          expect(Arr.filter(written, (one) => one.name === "held")).toEqual([]);

          const outlived = yield* watchable;
          const watched = yield* endsWithAHeldCheck(String(outlived.pid), () => outlived.kill);
          expect(watched.running).toEqual([false, false]);
        }),
      ),
  );

  const notedIn = (notes: string, file: string) =>
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) => fs.readFileString(`${notes}/${file}`)),
      Effect.map((text) => Arr.filter(Str.split(text, "\n"), (line) => line !== "")),
      Effect.orElseSucceed(() => []),
    );

  const releasedOnce = (state: string, runId: string, notes: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const client = yield* connect(state);
        yield* fs.writeFileString(`${notes}/release`, "");
        yield* until(
          () => client.status({ runId }),
          (status) => status.status === "complete",
        );
        const recorded = yield* hostRecords(state, readVerifications(evidenceDir(state, runId)));
        return Arr.filter(recorded, (one) => one.name === "held");
      }),
    ).pipe(Effect.orDie);

  test.skipIf(process.platform !== "linux")(
    "a check a killed host left is ended by the next host, named on its Run, and run once more",
    () =>
      proves(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const killed = yield* endsWithAHeldCheck("", ({ pid }) =>
            Effect.asVoid(signalProcess(pid, "SIGKILL")),
          );
          const { state, runId, notes } = killed;
          expect(killed.running).toEqual([true, true]);
          const run = `${state}/runs/${runId}`;
          const stale = yield* hostRecords(state, verifyingOf(runId));
          expect(stale).not.toBeNull();
          const [record] = yield* checksAt(state);
          yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));

          yield* Effect.scoped(
            connect(state).pipe(Effect.flatMap((client) => client.identity())),
          ).pipe(Effect.orDie);
          yield* until(
            () => notedIn(notes, "starts"),
            (pids) => pids.length === 2,
          );
          expect(yield* Effect.forEach(killed.check, stillRunning)).toEqual([false, false]);
          expect(yield* notedIn(notes, "overlaps")).toEqual([]);
          expect(yield* fs.readFileString(`${run}/log.txt`)).toContain(
            `check held (pass gate) of ${runId}, left running by host ${killed.host} `,
          );
          expect(Arr.map(yield* checksAt(state), (one) => one.id)).not.toContain(record!.id);
          expect((yield* hostRecords(state, verifyingOf(runId)))?.started).not.toBe(stale?.started);

          expect(yield* releasedOnce(state, runId, notes)).toHaveLength(1);
          expect(yield* notedIn(notes, "starts")).toHaveLength(2);
        }),
      ),
  );

  test.skipIf(process.platform !== "linux")(
    "a restart onto the same build hands the check over, and it is recorded once",
    () =>
      proves(
        Effect.gen(function* () {
          const { state, runId, who, check, notes } = yield* runsAHeldCheck("");
          const adopted = Arr.map(yield* checksAt(state), (one) => one.id);
          yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));
          const restarted = yield* restartHost(state).pipe(Effect.orDie);
          expect(restarted.before?.pid).toBe(who.pid);
          expect(restarted.after.build).toBe(who.build);
          expect(restarted.after.pid).not.toBe(who.pid);
          expect(yield* signalProcess(who.pid)).toBe(false);
          expect(yield* Effect.forEach(check, stillRunning)).toEqual([true, true]);
          const fs = yield* FileSystem.FileSystem;
          const tookOver = `took over check held of ${runId} from host ${who.pid}`;
          // WARNING: host.log is flushed in batches, so a line logged before the host answered may land after.
          const log = yield* until(
            () => fs.readFileString(`${state}/host.log`),
            (read) => Str.includes(tookOver)(read),
          );
          expect(log).not.toContain(`ended check held of ${runId}`);
          expect(Arr.map(yield* checksAt(state), (one) => one.id)).toEqual(adopted);

          const recorded = yield* releasedOnce(state, runId, notes);
          expect(recorded).toHaveLength(1);
          expect(yield* notedIn(notes, "starts")).toEqual([String(check[0]!.pid)]);
          expect(yield* notedIn(notes, "overlaps")).toEqual([]);
        }),
      ),
  );

  const OLDER = "0.0.1";
  const handedCheck = `${root}test/fixtures/checks/handed.sh`;

  const runsOnAnOlderHost = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { wf, project, state } = yield* workspace("collie-host-handover-");
    yield* fs.copyFile(`${fixtures}/checking.workflow.ts`, `${wf}/checking.workflow.ts`);
    const notes = `${project}-notes`;
    yield* fs.makeDirectory(notes);
    yield* fs.writeFileString(
      `${project}/.collie/verify.json`,
      yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(VerifySpecSchema)))([
        { name: "handed", executable: handedCheck, argv: [notes], cwd: "." },
      ]).pipe(Effect.orDie),
    );
    for (const args of [
      ["init", "-q"],
      ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A"],
      ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "first"],
    ]) {
      yield* exec(["git", ...args], { cwd: project });
    }
    yield* Effect.addFinalizer(() =>
      fs.writeFileString(`${notes}/release`, "").pipe(Effect.ignore),
    );
    const began = yield* Clock.currentTimeMillis;
    const { old, runId, started } = yield* Effect.scoped(
      Effect.gen(function* () {
        const client = yield* connect(state, {
          build: OLDER,
          hostEnv: { COLLIE_TEST_BUILD: OLDER },
        });
        const old = yield* client.identity();
        const started = Duration.millis((yield* Clock.currentTimeMillis) - began);
        const run = yield* client.start({
          project,
          id: "checking",
          request: "req-1",
          input: { check: "handed", cwd: project },
        });
        return { old, runId: run.runId, started };
      }),
    ).pipe(Effect.orDie);
    yield* Effect.addFinalizer(() => signalProcess(old.pid, "SIGKILL"));
    yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));
    const [pid] = yield* until(
      () => notedIn(notes, "starts"),
      (pids) => pids.length === 1,
    );
    const check = { pid: Number(pid), started: (yield* startedOf(Number(pid))) ?? "" };
    yield* recordedChecks(state, 1);
    return { state, notes, runId, old, check, started };
  });

  const handedRecorded = (state: string, runId: string, notes: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const client = yield* connect(state);
        yield* fs.writeFileString(`${notes}/release`, "");
        yield* until(
          () => client.status({ runId }),
          (status) => status.status === "complete",
        );
        const recorded = yield* hostRecords(state, readVerifications(evidenceDir(state, runId)));
        return {
          recorded: Arr.filter(recorded, (one) => one.name === "handed"),
          runs: yield* notedIn(notes, "count"),
          log: yield* fs.readFileString(`${state}/host.log`),
        };
      }),
    ).pipe(Effect.orDie);

  const takesOverTheCheck = (
    replace: (
      state: string,
    ) => Effect.Effect<
      unknown,
      never,
      FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
    >,
  ) =>
    proves(
      Effect.gen(function* () {
        const { state, notes, runId, old, check, started } = yield* runsOnAnOlderHost;
        const grace = yield* Config.Duration("COLLIE_HOST_STOP_GRACE");
        const began = yield* Clock.currentTimeMillis;
        yield* replace(state);
        const took = Duration.millis((yield* Clock.currentTimeMillis) - began);

        expect(yield* signalProcess(old.pid)).toBe(false);
        expect(yield* stillRunning(check)).toBe(true);
        expect(
          Duration.isLessThanOrEqualTo(
            took,
            Duration.sum(
              Duration.sum(grace, KILL_CEILING),
              Duration.sum(started, Duration.seconds(2)),
            ),
          ),
        ).toBe(true);

        const { recorded, runs, log } = yield* handedRecorded(state, runId, notes);
        expect(runs).toHaveLength(1);
        expect(yield* notedIn(notes, "starts")).toEqual([String(check.pid)]);
        expect(recorded).toHaveLength(1);
        expect(recorded[0]).toMatchObject({
          exit: 3,
          tail: { stdout: "out\ndone\n", stderr: "err\n" },
        });
        expect(log).not.toContain(`ended check handed of ${runId}`);
      }),
    );

  test.skipIf(process.platform !== "linux")(
    "a newer client takes the host over without ending its check, which is recorded once with what it produced",
    () =>
      takesOverTheCheck((state) =>
        Effect.scoped(connect(state).pipe(Effect.flatMap((client) => client.identity()))).pipe(
          Effect.orDie,
        ),
      ),
  );

  test.skipIf(process.platform !== "linux")(
    "a restart onto a newer build hands over the check, which is recorded once with what it produced",
    () => takesOverTheCheck((state) => restartHost(state).pipe(Effect.orDie)),
  );

  const termWaits = (status: string) =>
    Arr.some(Str.split(status, "\n"), (line) => {
      const [key, mask = ""] = Str.split(line, ":\t");
      return (key === "ShdPnd" || key === "SigPnd") && (BigInt(`0x${mask}`) & 0x40_00n) !== 0n;
    });

  const takesOverFromASlowHost = (
    replace: (
      state: string,
    ) => Effect.Effect<
      unknown,
      never,
      FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
    >,
  ) =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { state, notes, runId, old, check } = yield* runsOnAnOlderHost;
        yield* signalProcess(old.pid, "SIGSTOP");
        yield* Effect.forkScoped(
          until(
            () => fs.readFileString(`/proc/${old.pid}/status`).pipe(Effect.orElseSucceed(() => "")),
            termWaits,
          ).pipe(Effect.andThen(signalProcess(old.pid, "SIGCONT"))),
        );
        yield* fastForward(replace(state), 5);

        expect(yield* signalProcess(old.pid)).toBe(false);
        expect(yield* stillRunning(check)).toBe(true);
        const { recorded, runs, log } = yield* handedRecorded(state, runId, notes);
        expect(runs).toHaveLength(1);
        expect(recorded).toHaveLength(1);
        expect(log).not.toContain(`ended check handed of ${runId}`);
      }),
    );

  test.skipIf(process.platform !== "linux")(
    "a newer client an older host is too slow to answer takes its check over all the same",
    () =>
      takesOverFromASlowHost((state) =>
        Effect.scoped(connect(state).pipe(Effect.flatMap((client) => client.identity()))).pipe(
          Effect.orDie,
        ),
      ),
  );

  test.skipIf(process.platform !== "linux")(
    "a restart onto a newer build hands over the check of a host too slow to answer",
    () => takesOverFromASlowHost((state) => restartHost(state).pipe(Effect.orDie)),
  );

  test.skipIf(process.platform !== "linux")(
    "an agent's verify waiting on a host a newer client replaces returns its check's result, run once",
    () =>
      proves(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { project, state } = yield* workspace("collie-host-verify-follow-");
          const notes = `${project}-notes`;
          yield* fs.makeDirectory(notes);
          yield* Effect.addFinalizer(() =>
            fs.writeFileString(`${notes}/release`, "").pipe(Effect.ignore),
          );
          yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));
          const older = yield* connect(state, {
            build: OLDER,
            hostEnv: { COLLIE_TEST_BUILD: OLDER },
          }).pipe(Effect.orDie);
          const { runId } = yield* older
            .start({ project, id: "stubborn", request: "req-1", input: { marker: `${notes}/m` } })
            .pipe(Effect.orDie);
          const events = followVerify(
            state,
            older.verify({
              runId,
              name: "handed",
              executable: handedCheck,
              argv: [notes],
              cwd: project,
              expect: "pass",
            }),
            () => Effect.void,
          );
          const verifying = yield* events.pipe(Stream.runCollect, Effect.forkScoped);
          yield* until(
            () => notedIn(notes, "starts"),
            (pids) => pids.length === 1,
          );

          yield* Effect.scoped(
            connect(state).pipe(Effect.flatMap((client) => client.identity())),
          ).pipe(Effect.orDie);
          yield* fs.writeFileString(`${notes}/release`, "");
          const got = yield* Fiber.join(verifying).pipe(Effect.timeout("60 seconds"), Effect.orDie);
          const result = Arr.findLast(got, (event) => event._tag === "Result");
          expect(Option.getOrUndefined(result)).toMatchObject({
            verification: {
              name: "handed",
              exit: 3,
              tail: { stdout: "out\ndone\n", stderr: "err\n" },
            },
          });
          expect(yield* notedIn(notes, "count")).toHaveLength(1);
          const recorded = yield* hostRecords(state, readVerifications(evidenceDir(state, runId)));
          expect(Arr.filter(recorded, (one) => one.name === "handed")).toHaveLength(1);
        }),
      ),
  );

  test.skipIf(process.platform !== "linux")(
    "a check an older host left when it was killed is ended by the newer host rather than taken over",
    () =>
      proves(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { state, runId, old, check } = yield* runsOnAnOlderHost;
          yield* signalProcess(old.pid, "SIGKILL");
          yield* until(
            () => signalProcess(old.pid),
            (alive) => !alive,
          );

          yield* Effect.scoped(
            connect(state).pipe(Effect.flatMap((client) => client.identity())),
          ).pipe(Effect.orDie);
          const said = `check handed (pass gate) of ${runId}, left running by host ${old.pid} `;
          yield* until(
            () =>
              fs
                .readFileString(`${state}/runs/${runId}/log.txt`)
                .pipe(Effect.orElseSucceed(() => "")),
            (log) => pipe_(log, Str.includes(said)),
          );
          expect(yield* stillRunning(check)).toBe(false);
        }),
      ),
  );

  test.skipIf(process.platform !== "linux")(
    "a starting host ends only the checks its installation left, and says which it found gone",
    () =>
      proves(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { state } = yield* workspace("collie-host-leftovers-");
          const installation = "installation-under-test";
          yield* fs.writeFileString(`${state}/installation`, `${installation}\n`);
          const notes = `${state}-notes`;
          yield* fs.makeDirectory(notes);
          yield* Effect.addFinalizer(() =>
            fs.writeFileString(`${notes}/release`, "").pipe(Effect.ignore),
          );
          const nobodys = (env: ReadonlyArray<string>, argv: ReadonlyArray<string>) =>
            startDetached(["env", "-u", CHECK_INSTALLATION, "-u", CHECK_ID, ...env, ...argv]);
          const sleeper = (env: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              const pid = yield* nobodys(env, ["sleep", "60"]);
              yield* Effect.addFinalizer(() => signalProcess(pid, "SIGKILL"));
              return { pid, started: (yield* startedOf(pid)) ?? "" };
            });

          const reused = yield* sleeper([]);
          const theirs = yield* sleeper([
            `${CHECK_INSTALLATION}=another-installation`,
            `${CHECK_ID}=run-two@1-theirs`,
          ]);
          const unmarked = yield* sleeper([]);
          yield* nobodys(
            [`${CHECK_INSTALLATION}=${installation}`, `${CHECK_ID}=run-four@1-ours`],
            [heldCheck, notes],
          );
          const ours = yield* Effect.forEach(["starts", "children"], (file) =>
            until(
              () => notedIn(notes, file),
              (pids) => pids.length === 1,
            ).pipe(
              Effect.map(([pid]) => Number(pid)),
              Effect.flatMap((pid) =>
                Effect.map(startedOf(pid), (started) => ({ pid, started: started ?? "" })),
              ),
            ),
          );
          yield* fs.makeDirectory(`${state}/runs/run-four`, { recursive: true });
          const recorded = (record: CheckRecord) =>
            hostRunRecords(() => state).setControl(
              RUNNING_CHECK,
              "",
              encodeCheckRecord(record),
              record.id,
            );
          yield* recorded({
            id: "run-one@1-reused",
            run: "run-one",
            name: "held",
            by: "collie",
            leader: { pid: reused.pid, started: "not-its-start", group: reused.pid },
            host: { pid: 4241, started: "1" },
            started: "2026-10-19T00:00:00.000Z",
          });
          yield* recorded({
            id: "run-four@1-ours",
            run: "run-four",
            name: "held",
            pass: "gate",
            by: "collie",
            leader: { pid: ours[0]!.pid, started: ours[0]!.started, group: ours[0]!.pid },
            host: { pid: 4242, started: "2" },
            started: "2026-10-19T00:00:00.000Z",
          });

          yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));
          yield* Effect.scoped(
            connect(state).pipe(Effect.flatMap((client) => client.identity())),
          ).pipe(Effect.orDie);

          yield* until(
            () => Effect.forEach(ours, stillRunning),
            (running) => !Arr.some(running, Boolean),
          );
          yield* until(
            () => checksAt(state),
            (records) => records.length === 0,
          );
          yield* until(
            () =>
              Effect.all([
                fs.readFileString(`${state}/runs/run-four/log.txt`),
                fs.readFileString(`${state}/host.log`),
              ]).pipe(Effect.orElseSucceed(() => ["", ""])),
            ([run, host]) =>
              pipe_(
                run,
                Str.includes(
                  "check held (pass gate) of run-four, left running by host 4242 (started 2): ended",
                ),
              ) &&
              pipe_(
                host,
                Str.includes(
                  "check held of run-one, left running by host 4241 (started 1): already gone",
                ),
              ),
          );
          expect(yield* Effect.forEach([reused, theirs, unmarked], stillRunning)).toEqual([
            true,
            true,
            true,
          ]);
        }),
      ),
  );

  test("a lock left by a dead host is recovered without touching the process that has its pid", () =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { state } = yield* workspace("collie-host-stale-");
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const bystander = yield* spawner.spawn(
          ChildProcess.make("sleep", ["30"], { stdout: "ignore", stderr: "ignore" }),
        );
        yield* fs.writeFileString(`${state}/host.lock`, `{"pid":${bystander.pid},"start":"0"}\n`);
        yield* fs.writeFileString(`${state}/host.sock`, "");

        const who = yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.orDie);
        expect(who.pid).not.toBe(bystander.pid);
        // WARNING: the claim's identity decides staleness, never a signal to a pid a new process may have inherited.
        expect((yield* ownerOf(state))?.pid).toBe(who.pid);
        expect(yield* signalProcess(bystander.pid)).toBe(true);
        yield* stopHost(state);
      }),
    ));

  test("an older client connecting for any other command is refused, naming the host's build and not a restart", () =>
    proves(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-host-old-client-");
        const who = yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.orDie);

        const refused = yield* Effect.scoped(connect(state, { build: "0.0.0-elsewhere" })).pipe(
          Effect.flip,
        );
        if (refused._tag !== "HostVersionMismatch") {
          throw new Error(`connected, or refused with ${refused._tag}`);
        }
        expect(refused).toMatchObject({
          host: who.build,
          client: "0.0.0-elsewhere",
          pid: who.pid,
        });
        expect(refused.restart).toContain(who.build);
        expect(refused.restart).not.toContain("collie host restart");
        expect((yield* ownerOf(state))?.pid).toBe(who.pid);

        const again = yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.orDie);
        expect(again).toMatchObject({ pid: who.pid, build: who.build });
        yield* stopHost(state);
      }),
    ));

  test.skipIf(process.platform !== "linux")(
    "an older client's restart is refused, leaving the host and its running check untouched",
    () =>
      proves(
        Effect.gen(function* () {
          const { state, runId, who, check, notes } = yield* runsAHeldCheck("");
          yield* Effect.addFinalizer(() => stopHost(state).pipe(Effect.ignore));

          const refused = yield* restartHost(state, { build: OLDER }).pipe(Effect.flip);
          if (refused._tag !== "HostVersionMismatch") {
            throw new Error(`restarted, or refused with ${refused._tag}`);
          }
          expect(refused).toMatchObject({ host: who.build, client: OLDER, pid: who.pid });
          expect(refused.restart).toContain(who.build);
          expect(refused.restart).not.toContain("collie host restart");
          expect((yield* ownerOf(state))?.pid).toBe(who.pid);
          const after = yield* Effect.scoped(
            connect(state).pipe(Effect.flatMap((client) => client.identity())),
          ).pipe(Effect.orDie);
          expect(after).toMatchObject({ pid: who.pid, build: who.build });
          expect(yield* Effect.forEach(check, stillRunning)).toEqual([true, true]);

          const recorded = yield* releasedOnce(state, runId, notes);
          expect(recorded).toHaveLength(1);
          expect(yield* notedIn(notes, "starts")).toEqual([String(check[0]!.pid)]);
        }),
      ),
  );

  test("a client newer than the host stops it and starts a host of its own", () =>
    proves(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-host-newer-");
        const old = yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.orDie);

        const refused = yield* Effect.scoped(connect(state, { build: "999.0.0" })).pipe(
          Effect.flip,
        );
        expect(refused._tag).toBe("HostVersionMismatch");
        const now = yield* ownerOf(state);
        expect(now?.pid).not.toBe(old.pid);
        expect(yield* signalProcess(old.pid)).toBe(false);
        yield* stopHost(state);
      }),
    ));

  test("a newer client of the release placed inside a clone install replaces that clone's host", () =>
    proves(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-host-clone-");
        const old = yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.orDie);

        yield* Effect.scoped(connect(state, { build: "999.0.0" })).pipe(
          Effect.flip,
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ COLLIE_ROOT: `${old.root}/release` }),
            ),
          ),
        );
        expect(yield* signalProcess(old.pid)).toBe(false);
        yield* stopHost(state).pipe(Effect.ignore);
      }),
    ));

  test("a newer client replaces a host that does not stop when asked, within seconds", () =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { project, state } = yield* workspace("collie-host-wedged-");
        const marker = `${state}/started`;
        const old = yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(state, { hostEnv: { COLLIE_HOST_STOP_GRACE: "1 hour" } });
            yield* client.start({ project, id: "stubborn", request: "req-1", input: { marker } });
            return yield* client.identity();
          }),
        ).pipe(Effect.orDie);
        yield* until(() => fs.exists(marker), Boolean);

        const refused = yield* Effect.scoped(connect(state, { build: "999.0.0" })).pipe(
          (effect) => fastForward(effect, 5),
          Effect.flip,
        );
        expect(refused._tag).toBe("HostVersionMismatch");
        expect(yield* signalProcess(old.pid)).toBe(false);
        expect((yield* ownerOf(state))?.pid).not.toBe(old.pid);
        yield* stopHost(state);
      }),
    ));

  const pauseHost = (state: string, pid: number) =>
    Effect.gen(function* () {
      const signalled = yield* signalProcess(pid, "SIGSTOP");
      yield* Effect.addFinalizer(() => signalProcess(pid, "SIGCONT"));
      expect(signalled).toBe(true);
      yield* until(
        () =>
          exec(["ps", "-o", "stat=", "-p", String(pid)]).pipe(
            Effect.map((read) => {
              expect(read.exitCode).toBe(0);
              return Str.trim(read.stdout);
            }),
          ),
        (status) => Str.startsWith("T")(status) || Str.startsWith("t")(status),
      );
      expect((yield* ownerOf(state))?.pid).toBe(pid);
    });

  test("a host that takes the connection and never answers is reported rather than waited on", () =>
    proves(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-host-silent-");
        const fs = yield* FileSystem.FileSystem;
        const who = yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.orDie);
        yield* pauseHost(state, who.pid);
        const outcome = yield* Effect.scoped(
          connect(state).pipe(
            Effect.flatMap((client) => client.identity().pipe(Effect.timeoutOption("1 second"))),
          ),
        ).pipe(fastForward, Effect.result);
        if (outcome._tag === "Success") {
          throw new Error(
            `stopped host unexpectedly accepted a client: ${Bun.inspect({
              stopped: who,
              answer: outcome.success,
              owner: yield* ownerOf(state),
              process: yield* exec(["ps", "-o", "stat=", "-p", String(who.pid)]),
              log: yield* fs.readFileString(outputOf(state)).pipe(Effect.orElseSucceed(() => "")),
            })}`,
          );
        }
        const refused = outcome.failure;
        if (refused._tag !== "HostUnavailable") {
          throw new Error(`connected, or refused with ${refused._tag}`);
        }
        expect(refused.reason).toContain(`pid ${who.pid} owns the directory and is not answering`);
        yield* signalProcess(who.pid, "SIGCONT");
        yield* stopHost(state);
      }),
    ));

  test("a newer client replaces an older host that does not answer, by the build it recorded", () =>
    proves(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-host-silent-older-");
        const old = yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.orDie);
        yield* pauseHost(state, old.pid);

        const refused = yield* Effect.scoped(connect(state, { build: "999.0.0" })).pipe(
          (effect) => fastForward(effect, 5),
          Effect.flip,
        );
        expect(refused._tag).toBe("HostVersionMismatch");
        expect(yield* signalProcess(old.pid)).toBe(false);
        expect((yield* ownerOf(state))?.pid).not.toBe(old.pid);
        yield* stopHost(state);
      }),
    ));

  test("an older client's command is refused by a silent newer host, naming the build it recorded", () =>
    proves(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-host-silent-newer-");
        const who = yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.orDie);
        yield* pauseHost(state, who.pid);

        const refused = yield* Effect.scoped(connect(state, { build: OLDER })).pipe(
          (effect) => fastForward(effect, 5),
          Effect.flip,
        );
        if (refused._tag !== "HostVersionMismatch") {
          throw new Error(`connected, or refused with ${refused._tag}`);
        }
        expect(refused.host).toBe(who.build);
        expect(refused.restart).toContain(who.build);
        expect(refused.restart).not.toContain("collie host restart");
        expect((yield* ownerOf(state))?.pid).toBe(who.pid);
        yield* signalProcess(who.pid, "SIGCONT");
        yield* stopHost(state);
      }),
    ));

  test("an older client's restart is refused by a silent host of another installation", () =>
    proves(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-host-silent-elsewhere-");
        const old = yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.orDie);
        yield* pauseHost(state, old.pid);

        const refused = yield* restartHost(state, { build: OLDER }).pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ COLLIE_ROOT: "/elsewhere" })),
          ),
          (effect) => fastForward(effect, 5),
          Effect.flip,
        );
        if (refused._tag !== "HostVersionMismatch") {
          throw new Error(`restarted, or refused with ${refused._tag}`);
        }
        expect(refused.host).toBe(old.build);
        expect(refused.restart).toContain(old.build);
        expect(yield* signalProcess(old.pid)).toBe(true);
        expect((yield* ownerOf(state))?.pid).toBe(old.pid);
        yield* signalProcess(old.pid, "SIGCONT");
        yield* stopHost(state);
      }),
    ));

  test("a newer client from another installation leaves the host running and says why", () =>
    proves(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-host-elsewhere-");
        const who = yield* Effect.scoped(
          connect(state).pipe(Effect.flatMap((client) => client.identity())),
        ).pipe(Effect.orDie);

        const refused = yield* Effect.scoped(connect(state, { build: "999.0.0" })).pipe(
          Effect.flip,
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ COLLIE_ROOT: "/elsewhere" })),
          ),
        );
        if (refused._tag !== "HostVersionMismatch") {
          throw new Error(`connected, or refused with ${refused._tag}`);
        }
        expect(refused.restart).toContain("COLLIE_STATE_DIR");
        expect((yield* ownerOf(state))?.pid).toBe(who.pid);
        yield* stopHost(state);
      }),
    ));

  test("a live owner that has not said which build it is is left alone rather than signalled", () =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { state } = yield* workspace("collie-host-unpublished-");
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const owner = yield* spawner.spawn(
          ChildProcess.make("sleep", ["30"], { stdout: "ignore", stderr: "ignore" }),
        );
        yield* Effect.addFinalizer(() => signalProcess(owner.pid, "SIGKILL"));
        yield* fs.writeFileString(
          `${state}/host.lock`,
          `{"pid":${owner.pid},"start":${stringifyJson(yield* startedOf(owner.pid))}}\n`,
        );

        const refused = yield* restartHost(state).pipe(
          (effect) => fastForward(effect, 5),
          Effect.flip,
        );
        if (refused._tag !== "HostUnavailable") {
          throw new Error(`restarted, or refused with ${refused._tag}`);
        }
        expect(refused.reason).toContain(`pid ${owner.pid} owns the directory`);
        expect(yield* signalProcess(owner.pid)).toBe(true);
        expect((yield* ownerOf(state))?.pid).toBe(owner.pid);
      }),
    ));

  test("a record left by the owner whose pid this one took is not read as this owner's", () =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { state } = yield* workspace("collie-host-reused-pid-");
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const owner = yield* spawner.spawn(
          ChildProcess.make("sleep", ["30"], { stdout: "ignore", stderr: "ignore" }),
        );
        yield* Effect.addFinalizer(() => signalProcess(owner.pid, "SIGKILL"));
        yield* fs.writeFileString(
          `${state}/host.lock`,
          `{"pid":${owner.pid},"start":${stringifyJson(yield* startedOf(owner.pid))}}\n`,
        );
        yield* fs.writeFileString(
          `${state}/host.build`,
          `{"pid":${owner.pid},"build":${stringifyJson(OLDER)},"root":${stringifyJson(root)},"started":"0"}\n`,
        );

        const refused = yield* restartHost(state).pipe(
          (effect) => fastForward(effect, 5),
          Effect.flip,
        );
        if (refused._tag !== "HostUnavailable") {
          throw new Error(`restarted, or refused with ${refused._tag}`);
        }
        expect(refused.reason).toContain(`pid ${owner.pid} owns the directory`);
        expect(yield* signalProcess(owner.pid)).toBe(true);
        expect((yield* ownerOf(state))?.pid).toBe(owner.pid);
      }),
    ));

  test("a record with no start token does not make a live owner the one to signal", () =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { state } = yield* workspace("collie-host-tokenless-record-");
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const owner = yield* spawner.spawn(
          ChildProcess.make("sleep", ["30"], { stdout: "ignore", stderr: "ignore" }),
        );
        yield* Effect.addFinalizer(() => signalProcess(owner.pid, "SIGKILL"));
        yield* fs.writeFileString(
          `${state}/host.lock`,
          `{"pid":${owner.pid},"start":${stringifyJson(yield* startedOf(owner.pid))}}\n`,
        );
        yield* fs.writeFileString(
          `${state}/host.build`,
          `{"pid":${owner.pid},"build":${stringifyJson(OLDER)},"root":${stringifyJson(root)}}\n`,
        );

        const restarted = yield* restartHost(state).pipe(
          (effect) => fastForward(effect, 5),
          Effect.flip,
        );
        if (restarted._tag !== "HostUnavailable") {
          throw new Error(`restarted, or refused with ${restarted._tag}`);
        }
        expect(yield* signalProcess(owner.pid)).toBe(true);
        const connected = yield* Effect.scoped(connect(state)).pipe(
          (effect) => fastForward(effect, 5),
          Effect.flip,
        );
        if (connected._tag !== "HostUnavailable") {
          throw new Error(`connected, or refused with ${connected._tag}`);
        }
        expect(yield* signalProcess(owner.pid)).toBe(true);
        expect((yield* ownerOf(state))?.pid).toBe(owner.pid);
      }),
    ));

  test("a lock and a record that both leave the start token unknown are not a match", () =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { state } = yield* workspace("collie-host-unknown-start-");
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const owner = yield* spawner.spawn(
          ChildProcess.make("sleep", ["30"], { stdout: "ignore", stderr: "ignore" }),
        );
        yield* Effect.addFinalizer(() => signalProcess(owner.pid, "SIGKILL"));
        yield* fs.writeFileString(`${state}/host.lock`, `{"pid":${owner.pid},"start":null}\n`);
        yield* fs.writeFileString(
          `${state}/host.build`,
          `{"pid":${owner.pid},"build":${stringifyJson(OLDER)},"root":${stringifyJson(root)},"started":null}\n`,
        );

        const restarted = yield* restartHost(state).pipe(
          (effect) => fastForward(effect, 5),
          Effect.flip,
        );
        if (restarted._tag !== "HostUnavailable") {
          throw new Error(`restarted, or refused with ${restarted._tag}`);
        }
        expect(yield* signalProcess(owner.pid)).toBe(true);
        const connected = yield* Effect.scoped(connect(state)).pipe(
          (effect) => fastForward(effect, 5),
          Effect.flip,
        );
        if (connected._tag !== "HostUnavailable") {
          throw new Error(`connected, or refused with ${connected._tag}`);
        }
        expect(yield* signalProcess(owner.pid)).toBe(true);
        expect((yield* ownerOf(state))?.pid).toBe(owner.pid);
      }),
    ));

  test("a host that will not start is said out loud rather than waited on forever", () =>
    proves(
      Effect.gen(function* () {
        const { state } = yield* workspace("collie-host-unavailable-");
        const refused = yield* Effect.scoped(connect(state)).pipe(Effect.flip);
        if (refused._tag !== "HostUnavailable") {
          throw new Error(`connected, or refused with ${refused._tag}`);
        }
        expect(refused.reason).toContain("nothing owns the directory");
        expect(yield* ownerOf(state)).toBeNull();
      }),
      starts(["/bin/false"]),
    ));

  test("a host stops once its directory is gone, or the process it was to outlive no longer is", () =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const binary = yield* Config.option(Config.String("COLLIE_TEST_BINARY"));
        const command = Option.isSome(binary)
          ? [binary.value]
          : [process.execPath, `${root}src/main.ts`];
        const [executable = "bun", ...prefix] = command;
        // WARNING: not this test's child: a killed child would linger as a zombie that a signal still reaches.
        const detached = yield* exec(["sh", "-c", "sleep 60 >/dev/null 2>&1 & echo $!"]);
        const outlived = Number(Str.trim(detached.stdout));
        const suite = yield* suiteEnv;
        yield* Effect.addFinalizer(() => signalProcess(outlived, "SIGKILL"));
        const hostFor = (state: string, watch: string) =>
          spawner.spawn(
            ChildProcess.make(executable, [...prefix, "host", "--dir", state], {
              env: {
                HOME: state,
                PATH: "/usr/bin:/bin",
                COLLIE_ROOT: root,
                COLLIE_HOST_WATCH_PID: watch,
                COLLIE_TEST_ROOT: suite.COLLIE_TEST_ROOT,
              },
              extendEnv: false,
              stdout: "ignore",
              stderr: "ignore",
            }),
          );
        const owned = (state: string) =>
          until(
            () => ownerOf(state),
            (owner) => owner !== null,
          );
        const gone = <A, E>(host: { readonly exitCode: Effect.Effect<A, E> }) =>
          host.exitCode.pipe(Effect.timeout("20 seconds"), Effect.orDie);

        const watching = (yield* workspace("collie-host-watched-")).state;
        const watcher = yield* hostFor(watching, String(outlived));
        yield* owned(watching);
        yield* signalProcess(outlived, "SIGKILL");
        yield* gone(watcher);
        expect(yield* ownerOf(watching)).toBeNull();

        const removed = (yield* workspace("collie-host-removed-")).state;
        const orphan = yield* hostFor(removed, "");
        yield* owned(removed);
        // WARNING: rename, not delete: a recursive delete races the files the host still writes there.
        yield* fs.rename(removed, `${removed}.gone`);
        yield* gone(orphan);
      }),
    ));

  const hostFor = (pluginRoot: string) =>
    Effect.map(Config.option(Config.String("COLLIE_TEST_BINARY")), (binary) =>
      starts([
        "env",
        `COLLIE_ROOT=${pluginRoot}`,
        ...(Option.isSome(binary) ? [binary.value] : [process.execPath, `${root}src/main.ts`]),
      ]),
    );

  const identityAt = (pluginRoot: string) =>
    Effect.gen(function* () {
      const { state } = yield* workspace("collie-host-build-");
      const [who, snapshot] = yield* Effect.scoped(
        connect(state).pipe(
          Effect.flatMap((client) =>
            Effect.all([client.identity(), client.board().pipe(Stream.runHead)]),
          ),
        ),
      ).pipe(Effect.orDie, Effect.provide(yield* hostFor(pluginRoot)));
      yield* stopHost(state);
      return { ...who, board: Option.getOrUndefined(snapshot) };
    });

  test("a host on a development checkout names its build, and one on a release does not", () =>
    proves(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "collie-host-checkout-" });
        const git = (...args: Array<string>) =>
          exec(["git", "-C", checkout, ...args], {
            env: {
              PATH: "/usr/bin:/bin",
              GIT_AUTHOR_NAME: "t",
              GIT_AUTHOR_EMAIL: "t@example.com",
              GIT_COMMITTER_NAME: "t",
              GIT_COMMITTER_EMAIL: "t@example.com",
            },
          }).pipe(Effect.map((done) => Str.trim(done.stdout)));
        yield* git("init", "--quiet", "-b", "feature");
        yield* git("commit", "--quiet", "--allow-empty", "-m", "work");
        const sha = yield* git("rev-parse", "--short", "HEAD");
        const release = yield* fs.makeTempDirectoryScoped({ prefix: "collie-host-release-" });

        const development = yield* identityAt(checkout);
        const released = yield* identityAt(release);

        expect(development.development).toBe(`${development.build}+${sha}`);
        expect(released.development).toBeUndefined();
        expect(development.board).toMatchObject({ development: development.development });
        expect(released.board && "development" in released.board).toBe(false);
      }),
    ));
};
