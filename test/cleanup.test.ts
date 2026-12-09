import * as Str from "effect/String";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { expect, test } from "bun:test";
import {
  Clock,
  ConfigProvider,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Schema,
  flow,
  Result,
} from "effect";
import { readAudit } from "../src/audit";
import { loadEntry } from "../src/engine";
import { connect } from "../src/host";
import { connect as connectCore } from "../src/hc";
import { SETUP } from "./support/fake-hc";
import { record as recordProposal } from "../src/proposals";
import { CleanupReport } from "../src/board-model";
import {
  CHECK_ID,
  CHECK_INSTALLATION,
  hostCheckProcesses,
  runningChecks,
} from "../src/check-processes";
import { checksSweeper, generationsSweeper, judge, sweepAsked } from "../src/cleanup";
import type { Sweeper } from "../src/cleanup";
import { signalProcess } from "../src/lock";
import { startedOf, stillRunning } from "../src/processes";
import { sweepEvery } from "../src/side-jobs";
import { VerifySpecSchema } from "../src/verify-spec";
import { exec, startDetached } from "./support/command";
import { fastForward, runEffect } from "./support/effect";
import { fixtures, root, until } from "./support/host";
import { hostRecords, recordsAt } from "./support/records";
import { collie, proves } from "./support/world";
import type { World } from "./support/world";

const DAY_MS = 24 * 60 * 60_000;

const Listed = flow(Schema.decodeUnknownResult(CleanupReport), Result.getOrThrow);
const parsed = flow(
  Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown)),
  Result.getOrThrow,
);
const asJson = flow(Schema.encodeResult(Schema.fromJsonString(Schema.Unknown)), Result.getOrThrow);

const generation = (world: World, name: string, days: number, bytes = 8192) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = `${world.home}/.cache/collie/entries/generations/${name}`;
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* fs.writeFileString(`${dir}/entry.ts`, Str.repeat(bytes)("x"));
    const at = DateTime.toDateUtc(
      DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - days * DAY_MS),
    );
    yield* fs.utimes(dir, at, at);
    return dir;
  });

const leftRunning = (env: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const pid = yield* startDetached([
      "env",
      "-u",
      CHECK_INSTALLATION,
      "-u",
      CHECK_ID,
      ...env,
      "sleep",
      "120",
    ]);
    yield* Effect.addFinalizer(() => signalProcess(pid, "SIGKILL"));
    return { pid, started: (yield* startedOf(pid)) ?? "" };
  });

const RUNNING_FOR_MS = (2 * 60 + 10) * 60_000;

const leftCheck = (installation: string) =>
  Effect.gen(function* () {
    const id = `run-left@${(yield* Clock.currentTimeMillis) - RUNNING_FOR_MS - 30_000}-left`;
    const left = yield* leftRunning([`${CHECK_INSTALLATION}=${installation}`, `${CHECK_ID}=${id}`]);
    return { id, ...left };
  });

const installationIn = (world: World) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(`${world.state}/installation`),
  ).pipe(
    Effect.map((text) => Str.trim(text)),
    Effect.orDie,
  );

const checkItems = (listed: { readonly envelope: { readonly data?: unknown } }) => {
  const report = Listed(listed.envelope.data);
  return {
    remove: Arr.filter(report.remove, (item) => item.kind === "check"),
    keep: Arr.filter(report.keep, (item) => item.kind === "check"),
  };
};

const journalOf = (world: World) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs
      .readFileString(`${world.state}/cleanup.jsonl`)
      .pipe(Effect.orElseSucceed(() => ""));
  });

test("cleanup lists a generation unused for a week as removable, and keeps one used yesterday", () =>
  proves(
    "collie-cleanup-list-",
    (world) =>
      Effect.gen(function* () {
        const stale = yield* generation(world, "stale", 8);
        const used = yield* generation(world, "used", 1);

        const listed = yield* collie(world, ["cleanup"]);
        expect(listed.envelope).toMatchObject({ ok: true });
        const report = Listed(listed.envelope.data);
        const removable = Arr.filter(report.remove, (item) => item.kind === "generation");
        expect(Arr.map(removable, (item) => item.target)).toEqual([stale]);
        expect(removable[0]?.bytes).toBeGreaterThanOrEqual(8192);
        expect(removable[0]?.reason).toBe("unused for 8 days");
        expect(report.keep).toContainEqual({
          kind: "generation",
          target: used,
          reason: "used 1 day(s) ago",
        });
        expect(report.bytes).toBe(Arr.reduce(report.remove, 0, (sum, item) => sum + item.bytes));
        expect(yield* (yield* FileSystem.FileSystem).exists(stale)).toBe(true);
      }),
    [],
  ));

test("cleanup --apply removes exactly what it listed, and journals it as the CLI's", () =>
  proves(
    "collie-cleanup-apply-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stale = yield* generation(world, "stale", 8);
        const used = yield* generation(world, "used", 1);

        const swept = yield* collie(world, ["cleanup", "--apply", "--request-id", "c-1"]);
        expect(swept.envelope).toMatchObject({ ok: true });
        const report = Listed(swept.envelope.data);
        expect(Arr.map(report.remove, (item) => item.target)).toEqual([stale]);
        expect(report.bytes).toBeGreaterThanOrEqual(8192);
        expect(yield* fs.exists(stale)).toBe(false);
        expect(yield* fs.exists(used)).toBe(true);

        const lines = Str.split(Str.trim(yield* journalOf(world)), "\n");
        expect(lines).toHaveLength(1);
        expect(parsed(lines[0] ?? "{}")).toMatchObject({
          by: { origin: "cli", request: "c-1" },
          kind: "generation",
          target: stale,
          reason: "unused for 8 days",
        });

        const again = yield* collie(world, ["cleanup", "--apply", "--request-id", "c-1"]);
        expect(Arr.map(Listed(again.envelope.data).remove, (item) => item.target)).toEqual([stale]);
      }),
    [],
  ));

test("a sweep asked again under its request while it runs waits for it and answers with its report", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "sweep-twice-" });
      const trail = `${dir}/cleanup`;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let sweeps = 0;
      let left = 3;
      const slow: Sweeper = {
        kind: "generation",
        judge: Effect.gen(function* () {
          sweeps += 1;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return {
            remove:
              left === 0
                ? []
                : [{ kind: "generation", target: `${dir}/g${left}`, bytes: 10, reason: "unused" }],
            keep: [],
          };
        }),
        remove: () => Effect.sync(() => ((left -= 1), { freed: 10 })),
      };
      const asked = (request: string) =>
        sweepAsked(
          trail,
          { operation: "cleanup", request, origin: "desktop", asked: {} },
          Effect.succeed([slow]),
          dir,
          { origin: "desktop", request },
        );

      const first = yield* Effect.forkScoped(asked("d-1"));
      yield* Deferred.await(started);
      const second = yield* Effect.forkScoped(asked("d-1"));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      const [one, two] = [yield* Fiber.join(first), yield* Fiber.join(second)];

      expect(sweeps).toBe(1);
      expect(one.remove).toHaveLength(1);
      expect(two).toEqual(one);
      expect(Arr.filter(yield* readAudit(trail), (line) => line.request === "d-1")).toHaveLength(1);

      yield* asked("d-2");
      expect(sweeps).toBe(2);
    }),
  ));

test("a sweep whose caller goes away still finishes and keeps its report for the same request", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "sweep-left-" });
      const trail = `${dir}/cleanup`;
      const removing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let sweeps = 0;
      let left = 1;
      const slow: Sweeper = {
        kind: "generation",
        judge: Effect.sync(() => {
          sweeps += 1;
          return {
            remove:
              left === 0
                ? []
                : [{ kind: "generation", target: `${dir}/g`, bytes: 1024, reason: "unused" }],
            keep: [],
          };
        }),
        remove: () =>
          Effect.gen(function* () {
            left -= 1;
            yield* Deferred.succeed(removing, undefined);
            yield* Deferred.await(release);
            return { freed: 1024 };
          }),
      };
      const asked = sweepAsked(
        trail,
        { operation: "cleanup", request: "d-1", origin: "desktop", asked: {} },
        Effect.succeed([slow]),
        dir,
        { origin: "desktop", request: "d-1" },
      );

      const first = yield* Effect.forkScoped(asked);
      yield* Deferred.await(removing);
      const gone = yield* Effect.forkScoped(Fiber.interrupt(first));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(gone);
      const again = yield* asked;

      expect(sweeps).toBe(1);
      expect(again.bytes).toBe(1024);
    }),
  ));

test("a cleanup listing asked while a sweep runs answers from the last judgement instead of judging behind it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "listing-during-sweep-" });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let sweeping = false;
      const slow: Sweeper = {
        kind: "generation",
        judge: Effect.gen(function* () {
          if (sweeping) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }
          return {
            remove: [{ kind: "generation", target: `${dir}/g`, bytes: 10, reason: "unused" }],
            keep: [],
          };
        }),
        remove: () => Effect.succeed({ freed: 10 }),
      };
      const before = yield* judge([slow], dir);
      sweeping = true;
      const running = yield* Effect.forkScoped(
        sweepAsked(
          `${dir}/cleanup`,
          { operation: "cleanup", request: "d-1", origin: "desktop", asked: {} },
          Effect.succeed([slow]),
          dir,
          { origin: "desktop", request: "d-1" },
        ),
      );
      yield* Deferred.await(started);

      const during = yield* judge([slow], dir).pipe(
        Effect.timeout("2 seconds"),
        Effect.ensuring(Deferred.succeed(release, undefined)),
      );
      yield* Fiber.join(running);

      expect(during).toEqual(before);
    }),
  ));

test("a sweep asked while the periodic sweep runs joins it instead of sweeping again behind it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "sweep-joins-" });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let sweeps = 0;
      const slow: Sweeper = {
        kind: "generation",
        judge: Effect.gen(function* () {
          sweeps += 1;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return {
            remove: [
              { kind: "generation", target: `${dir}/g${sweeps}`, bytes: 10, reason: "unused" },
            ],
            keep: [],
          };
        }),
        remove: () => Effect.succeed({ freed: 10 }),
      };
      yield* Effect.forkScoped(fastForward(sweepEvery(dir, Effect.succeed([slow])), 60_000));
      yield* Deferred.await(started);
      const asked = yield* Effect.forkScoped(
        sweepAsked(
          `${dir}/cleanup`,
          { operation: "cleanup", request: "d-1", origin: "desktop", asked: {} },
          Effect.succeed([slow]),
          dir,
          { origin: "desktop", request: "d-1" },
        ),
      );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      const report = yield* Fiber.join(asked).pipe(Effect.timeout("5 seconds"));

      expect(Arr.map(report.remove, (item) => item.target)).toEqual([`${dir}/g1`]);
    }),
  ));

test("a sweep asked while the periodic sweep runs still gets its report when that sweep ends before the request is read", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "sweep-joins-late-" });
      const trail = `${dir}/cleanup`;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      const read = yield* Deferred.make<void>();
      let sweeps = 0;
      const slow: Sweeper = {
        kind: "generation",
        judge: Effect.gen(function* () {
          sweeps += 1;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return {
            remove: [
              { kind: "generation", target: `${dir}/g${sweeps}`, bytes: 10, reason: "unused" },
            ],
            keep: [],
          };
        }),
        remove: () => Effect.succeed({ freed: 10 }),
      };
      yield* Effect.forkScoped(fastForward(sweepEvery(dir, Effect.succeed([slow])), 60_000));
      yield* Deferred.await(started);
      const asked = yield* Effect.forkScoped(
        sweepAsked(
          trail,
          { operation: "cleanup", request: "d-1", origin: "desktop", asked: {} },
          Effect.succeed([slow]),
          dir,
          { origin: "desktop", request: "d-1" },
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (path, encoding) =>
              Str.startsWith(trail)(path)
                ? Deferred.succeed(reading, undefined).pipe(
                    Effect.andThen(Deferred.await(read)),
                    Effect.andThen(fs.readFileString(path, encoding)),
                  )
                : fs.readFileString(path, encoding),
          }),
        ),
      );
      yield* Deferred.await(reading);
      yield* Deferred.succeed(release, undefined);
      yield* until(
        () => Effect.sync(() => sweeps),
        (count) => count >= 3,
      );
      yield* Deferred.succeed(read, undefined);
      const report = yield* Fiber.join(asked).pipe(Effect.timeout("5 seconds"));

      expect(Arr.map(report.remove, (item) => item.target)).toEqual([`${dir}/g1`]);
    }),
  ));

test("the host sweeps on its own every ten minutes, and journals it as its own", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "scheduled-" });
      const stale = `${dir}/generations/stale`;
      yield* fs.makeDirectory(stale, { recursive: true });
      const old = DateTime.toDateUtc(
        DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 8 * DAY_MS),
      );
      yield* fs.utimes(stale, old, old);
      yield* Effect.forkScoped(
        fastForward(
          sweepEvery(dir, Effect.succeed([generationsSweeper(`${dir}/generations`)])),
          60_000,
        ),
      );
      const journal = yield* until(
        () => fs.readFileString(`${dir}/cleanup.jsonl`).pipe(Effect.orElseSucceed(() => "")),
        (text) => text !== "",
      );
      expect(yield* fs.exists(stale)).toBe(false);
      expect(parsed(Str.trim(journal))).toMatchObject({
        by: "host",
        kind: "generation",
        target: stale,
      });
    }),
  ));

test("loading a module whose generation is already staged counts as using it", () =>
  runEffect(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "staged-" });
      yield* fs.makeDirectory(`${dir}/project`);
      yield* fs.copyFile(`${fixtures}/hello.workflow.ts`, `${dir}/project/hello.workflow.ts`);
      const generations = `${dir}/cache/collie/entries/generations`;
      const load = loadEntry(`${dir}/project/hello.workflow.ts`).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
      );
      const before = Bun.env.XDG_CACHE_HOME;
      Bun.env.XDG_CACHE_HOME = `${dir}/cache`;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (before === undefined) {
            delete Bun.env.XDG_CACHE_HOME;
          } else {
            Bun.env.XDG_CACHE_HOME = before;
          }
        }),
      );
      yield* load;
      const [staged] = yield* fs.readDirectory(generations);
      const old = DateTime.toDateUtc(
        DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 8 * DAY_MS),
      );
      yield* fs.utimes(`${generations}/${staged}`, old, old);

      yield* load;
      const info = yield* fs.stat(`${generations}/${staged}`);
      const used = Option.getOrThrow(info.mtime).getTime();
      expect((yield* Clock.currentTimeMillis) - used).toBeLessThan(DAY_MS);
    }),
  ));

test("chat's cleanup action sweeps through the same host operation, and says what it removed", () =>
  proves(
    "collie-cleanup-chat-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stale = yield* generation(world, "stale", 8);
        const file = "some-herd";
        const proposal = yield* recordProposal(file, {
          interpretation: "free some disk",
          targets: [],
          actions: [{ kind: "cleanup" }],
          allowedNow: [],
          intentVersions: {},
          by: "evaluator:e-1",
        }).pipe(Effect.provide(recordsAt(world.state)));
        yield* collie(world, ["cleanup"]);
        const client = yield* connect(world.state);
        yield* client.declare({ frontDoor: "chat" });
        const answered = yield* client.confirm({
          proposal: proposal.id,
          hash: proposal.content_hash,
          request: "r-1",
        });
        expect(answered.results).toMatchObject([{ index: 0, kind: "cleanup", state: "applied" }]);
        expect(answered.results[0]?.note).toStartWith("removed 1 item(s)");
        expect(yield* fs.exists(stale)).toBe(false);
        expect(parsed(Str.trim(yield* journalOf(world)))).toMatchObject({
          by: { origin: "chat" },
          target: stale,
        });
      }).pipe(Effect.orDie),
    [],
  ));

test("doctor's low-disk warning says what a sweep would free", () =>
  proves(
    "collie-cleanup-doctor-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* generation(world, "stale", 8, 64 * 1024);
        yield* collie(world, ["cleanup"]);
        const df = `${world.home}/df`;
        yield* fs.writeFileString(
          df,
          "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 104857600 96468992 8388608 92% /\n",
        );

        const doctor = yield* collie(world, ["doctor"], { COLLIE_DF: df });
        const checks = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            checks: Schema.Array(Schema.Struct({ name: Schema.String, detail: Schema.String })),
          }),
        )(doctor.envelope.data ?? doctor.envelope.error?.details).pipe(Effect.orDie);
        const disk = Option.getOrUndefined(
          Arr.findFirst(checks.checks, (check) => check.name === "disk"),
        );
        expect(disk?.detail).toMatch(
          /^\/ has 8\.0 GiB free \(8%\); `collie cleanup` would free \d/,
        );
      }),
    [],
  ));

test.skipIf(process.platform !== "linux")(
  "doctor warns while a check no host is collecting runs, and passes once cleanup ends it",
  () =>
    proves(
      "collie-cleanup-doctor-check-",
      (world) =>
        Effect.gen(function* () {
          yield* collie(world, ["cleanup"]);
          const left = yield* leftCheck(yield* installationIn(world));
          const checksOf = Effect.gen(function* () {
            const doctor = yield* collie(world, ["doctor"]);
            const report = yield* Schema.decodeUnknownEffect(
              Schema.Struct({
                checks: Schema.Array(
                  Schema.Struct({
                    name: Schema.String,
                    detail: Schema.String,
                    fix: Schema.String,
                    warn: Schema.optional(Schema.Boolean),
                  }),
                ),
              }),
            )(doctor.envelope.data ?? doctor.envelope.error?.details).pipe(Effect.orDie);
            return Option.getOrUndefined(
              Arr.findFirst(report.checks, (check) => check.name === "checks"),
            );
          });

          expect(yield* checksOf).toEqual({
            name: "checks",
            detail: `1 check process(es) no host is collecting: run-left's check ${left.id}, pid ${left.pid}, running 2h10m; no host is collecting it`,
            fix: "collie cleanup --apply",
            warn: true,
          });
          yield* collie(world, ["cleanup", "--apply"]);
          expect(yield* checksOf).toEqual({
            name: "checks",
            detail: "no check is running that no host is collecting",
            fix: "",
          });
        }),
      [],
    ),
);

test("cleanup keeps the compaction controls of an agent core starts while the host runs", () =>
  proves(
    "collie-cleanup-late-",
    (world, core) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const controls = `${world.state}/compaction/impl`;
        yield* fs.makeDirectory(controls, { recursive: true });
        yield* fs.writeFileString(
          `${controls}/control.json`,
          asJson({
            agent: "impl",
            harness: "codex",
            cwd: world.project,
            dir: controls,
            endpoint: null,
            pid: null,
            command: null,
            attempt: null,
          }),
        );
        const before = Listed((yield* collie(world, ["cleanup"])).envelope.data);
        expect(Arr.map(before.remove, (item) => item.target)).toContain(controls);

        yield* Effect.scoped(
          Effect.flatMap(connectCore(core.socketPath), (hc) =>
            hc.call("terminal.run", {
              name: "impl",
              argv: ["codex"],
              cwd: world.project,
              labels: { run: "r0" },
              [SETUP]: true,
            }),
          ),
        );
        const listed = yield* collie(world, ["cleanup"]);
        expect(listed.envelope.ok).toBe(true);
        expect(Arr.map(Listed(listed.envelope.data).remove, (item) => item.target)).not.toContain(
          controls,
        );
      }),
    [],
  ));

test.skipIf(process.platform !== "linux")(
  "cleanup lists a check no host is collecting and --apply ends it, leaving another installation's and an unmarked process alone",
  () =>
    proves(
      "collie-cleanup-check-",
      (world) =>
        Effect.gen(function* () {
          yield* collie(world, ["cleanup"]);
          const left = yield* leftCheck(yield* installationIn(world));
          const theirs = yield* leftRunning([
            `${CHECK_INSTALLATION}=another-installation`,
            `${CHECK_ID}=run-theirs@1-theirs`,
          ]);
          const unmarked = yield* leftRunning([]);

          const listed = checkItems(yield* collie(world, ["cleanup"]));
          expect(listed.keep).toEqual([]);
          expect(listed.remove).toEqual([
            {
              kind: "check",
              target: left.id,
              bytes: 0,
              reason: `run-left's check ${left.id}, pid ${left.pid}, running 2h10m; no host is collecting it`,
            },
          ]);

          const swept = yield* collie(world, ["cleanup", "--apply", "--request-id", "c-1"]);
          expect(Arr.map(checkItems(swept).remove, (item) => item.target)).toEqual([left.id]);
          expect(yield* stillRunning(left)).toBe(false);
          expect(yield* Effect.forEach([theirs, unmarked], stillRunning)).toEqual([true, true]);
          expect(parsed(Str.trim(yield* journalOf(world)))).toMatchObject({
            by: { origin: "cli", request: "c-1" },
            kind: "check",
            target: left.id,
            bytes: 0,
          });
          expect(checkItems(yield* collie(world, ["cleanup"])).remove).toEqual([]);
        }),
      [],
    ),
);

test.skipIf(process.platform !== "linux")(
  "cleanup lists a process an agent of this state directory left, kept while its Run is unknown",
  () =>
    proves(
      "collie-cleanup-agent-process-",
      (world) =>
        Effect.gen(function* () {
          yield* collie(world, ["cleanup"]);
          const marks = {
            COLLIE_STATE_DIR: world.state,
            COLLIE_RUN: "run-forgotten",
            COLLIE_AGENT: "gone",
          };
          const left = yield* leftRunning(
            Arr.map(Rec.toEntries(marks), ([name, value]) => `${name}=${value}`),
          );
          const listed = Listed((yield* collie(world, ["cleanup"])).envelope.data);
          expect(Arr.filter(listed.keep, (item) => item.kind === "agent-process")).toEqual([
            {
              kind: "agent-process",
              target: "gone of run-forgotten",
              reason: "its Run is not known to this host; 1 process(es)",
            },
          ]);
          yield* collie(world, ["cleanup", "--apply", "--request-id", "c-agent"]);
          expect(yield* stillRunning(left)).toBe(true);
        }),
      [],
    ),
);

test.skipIf(process.platform !== "linux")(
  "the host's own sweep ends a check no host is collecting, and journals it as its own",
  () =>
    runEffect(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "swept-checks-" });
        const checks = yield* hostCheckProcesses({
          dir,
          installation: "installation-under-test",
          sweep: true,
        });
        const left = yield* leftCheck("installation-under-test");
        yield* Effect.forkScoped(
          fastForward(sweepEvery(dir, Effect.succeed([checksSweeper(checks)])), 60_000),
        );
        const journal = yield* until(
          () => fs.readFileString(`${dir}/cleanup.jsonl`).pipe(Effect.orElseSucceed(() => "")),
          (text) => text !== "",
        );
        expect(parsed(Str.trim(journal))).toMatchObject({
          by: "host",
          kind: "check",
          target: left.id,
        });
        expect(yield* stillRunning(left)).toBe(false);
      }),
    ),
);

test.skipIf(process.platform !== "linux")(
  "cleanup keeps a check its host is collecting, and --apply leaves it running",
  () =>
    proves(
      "collie-cleanup-collected-",
      (world) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const notes = `${world.home}/notes`;
          yield* fs.makeDirectory(notes);
          yield* Effect.addFinalizer(() =>
            fs.writeFileString(`${notes}/release`, "").pipe(Effect.ignore),
          );
          yield* fs.makeDirectory(`${world.project}/.collie`);
          yield* fs.writeFileString(
            `${world.project}/.collie/verify.json`,
            yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Array(VerifySpecSchema)))([
              {
                name: "held",
                executable: `${root}test/fixtures/checks/held.sh`,
                argv: [notes],
                cwd: ".",
              },
            ]).pipe(Effect.orDie),
          );
          for (const args of [
            ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A"],
            ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "first"],
          ]) {
            yield* exec(["git", ...args], { cwd: world.project });
          }
          yield* collie(world, [
            "run",
            "start",
            "checking",
            "--input",
            "check=held",
            "--input",
            `cwd=${world.project}`,
          ]);
          const pid = Number(
            Str.trim(
              yield* until(
                () => fs.readFileString(`${notes}/starts`).pipe(Effect.orElseSucceed(() => "")),
                (text) => Str.trim(text) !== "",
              ),
            ),
          );
          const check = { pid, started: (yield* startedOf(pid)) ?? "" };
          const [record] = yield* until(
            () => hostRecords(world.state, runningChecks),
            (records) => records.length === 1,
          );
          const kept = {
            kind: "check",
            target: record!.id,
            reason: "this host is collecting it",
          };

          const listed = checkItems(yield* collie(world, ["cleanup"]));
          expect(listed).toEqual({ remove: [], keep: [kept] });
          const swept = checkItems(yield* collie(world, ["cleanup", "--apply"]));
          expect(swept).toEqual({ remove: [], keep: [kept] });
          expect(yield* stillRunning(check)).toBe(true);
        }),
      ["checking.workflow.ts"],
    ),
);

const runInCheckout = (
  world: World,
  args: ReadonlyArray<string>,
  ready: (status: string | undefined) => boolean,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const git = (...more: ReadonlyArray<string>) =>
      exec(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", ...more], {
        cwd: world.project,
      });
    yield* git("symbolic-ref", "HEAD", "refs/heads/master");
    yield* fs.writeFileString(`${world.project}/.gitignore`, "target/\nnode_modules/\n");
    yield* fs.writeFileString(`${world.project}/README.md`, "app\n");
    yield* git("add", ".");
    yield* git("commit", "-q", "-m", "init");
    yield* git("update-ref", "refs/remotes/origin/master", "HEAD");
    yield* git("remote", "add", "origin", "git@gitlab.example.com:group/app.git");
    const started = yield* collie(world, ["run", "start", ...args], {
      GITLAB_USER_LOGIN: "mk",
      GIT_SSH_COMMAND: "false",
    });
    expect(started.envelope.error).toBeUndefined();
    const runId = flow(
      Schema.decodeUnknownResult(Schema.Struct({ runId: Schema.String })),
      Result.getOrThrow,
    )(started.envelope.data).runId;
    const client = yield* connect(world.state);
    const view = yield* until(
      () => client.run({ runId }),
      (one) => ready(one?.status.status),
    );
    const checkout = view?.worktree?.path ?? "";
    expect(view?.worktree?.created_by_collie).toBe(true);
    const cache = `${checkout}/target`;
    yield* fs.makeDirectory(`${cache}/debug`, { recursive: true });
    yield* fs.writeFileString(
      `${cache}/CACHEDIR.TAG`,
      "Signature: 8a477f597d28d172789f06886806bc55\n",
    );
    yield* fs.writeFileString(`${cache}/debug/out`, Str.repeat(8192)("x"));
    yield* fs.makeDirectory(`${checkout}/node_modules`);
    yield* fs.writeFileString(`${checkout}/node_modules/index.js`, "");
    return { runId, checkout, cache };
  }).pipe(Effect.orDie);

const cacheItems = (listed: { readonly envelope: { readonly data?: unknown } }) => {
  const report = Listed(listed.envelope.data);
  return {
    remove: Arr.filter(report.remove, (item) => item.kind === "build-cache"),
    keep: Arr.filter(report.keep, (item) => item.kind === "build-cache"),
  };
};

// WARNING: A listing judges the board the host built last, which may lag this Run's latest state.
const cacheListing = (world: World, judged: (items: ReturnType<typeof cacheItems>) => boolean) =>
  until(() => Effect.map(collie(world, ["cleanup"]), cacheItems), judged);

test("cleanup lists the build cache of a checkout whose only Run failed, and --apply removes it alone", () =>
  proves(
    "collie-cleanup-build-cache-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { checkout, cache } = yield* runInCheckout(
          world,
          ["placed", "--input", "work=one", "--input", "ending=fail"],
          (status) => status === "failed",
        );

        const listed = yield* cacheListing(world, (items) => items.remove.length > 0);
        expect(Arr.map(listed.remove, (item) => [item.target, item.reason])).toEqual([
          [cache, "no live Run works in this checkout"],
        ]);
        expect(listed.remove[0]?.bytes).toBeGreaterThanOrEqual(8192);

        yield* collie(world, ["cleanup", "--apply", "--request-id", "c-1"]);
        expect(yield* fs.exists(cache)).toBe(false);
        expect(yield* fs.exists(`${checkout}/README.md`)).toBe(true);
        expect(yield* fs.exists(`${checkout}/node_modules/index.js`)).toBe(true);
        const journal = Arr.map(
          Arr.filter(Str.split(Str.trim(yield* journalOf(world)), "\n"), (line) => line !== ""),
          (line) => parsed(line),
        );
        expect(journal).toContainEqual(
          expect.objectContaining({ kind: "build-cache", target: cache }),
        );
      }),
    ["placed.workflow.ts"],
  ));

test("cleanup keeps the build cache of a checkout a live Run works in, naming that Run", () =>
  proves(
    "collie-cleanup-build-cache-live-",
    (world) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { runId, cache } = yield* runInCheckout(
          world,
          ["waits", "--input", "work=one"],
          (status) => status === "suspended",
        );

        const listed = yield* cacheListing(world, (items) => items.keep.length > 0);
        expect(listed.remove).toEqual([]);
        expect(listed.keep).toEqual([
          { kind: "build-cache", target: cache, reason: `${runId} still works in this checkout` },
        ]);

        yield* collie(world, ["cleanup", "--apply", "--request-id", "c-1"]);
        expect(yield* fs.exists(cache)).toBe(true);
      }),
    ["waits.workflow.ts"],
  ));
