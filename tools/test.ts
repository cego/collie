import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Str from "effect/String";
// WARNING: Effect has no CPU-count or shared system-temporary-directory service.
import { availableParallelism, tmpdir } from "node:os";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as BunServices from "@effect/platform-bun/BunServices";
import {
  Cause,
  Clock,
  Config,
  Console,
  Effect,
  Exit,
  FileSystem,
  Path,
  Runtime,
  Schema,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { budgetOf, startOnHold, STORE as store } from "./budget";
import type { Budget, Kind } from "./budget";
import {
  binDirectory,
  isTargeted,
  kindOf,
  prepareTimings,
  pressureAt,
  report,
  requestOf,
  timingFlags,
  turnFor,
} from "./test-run";
import { sweepEveryBase } from "../test/support/sweep";
import { testBunfig, testInstalls, testPackages } from "../test/support/packages";
import { LIVE_HARNESSES } from "../test/support/live-switch";

const args = Arr.drop(Bun.argv, 2);
const say = Console.error;

const suiteEnv = () => {
  const { [LIVE_HARNESSES]: _, ...rest } = process.env;
  return rest;
};

const compile = (entrypoint: string, outfile: string) =>
  Effect.promise(() =>
    Bun.build({
      entrypoints: [entrypoint],
      target: "bun",
      bytecode: true,
      format: "esm",
      compile: { outfile },
    }),
  ).pipe(Effect.map((result) => (result.success ? 0 : 1)));

const hashInputs = (patterns: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const files: Array<string> = [];
    for (const pattern of patterns) {
      for (const match of new Bun.Glob(pattern).scanSync({ dot: false })) {
        files.push(match);
      }
    }
    const sorted = Arr.sort(files, Order.String);
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(`${Bun.version}\0${process.platform}\0${process.arch}\0`);
    for (const file of sorted) {
      hasher.update(file);
      hasher.update("\0");
      hasher.update(yield* fs.readFile(file));
      hasher.update("\0");
    }
    return Str.slice(0, 16)(hasher.digest("hex"));
  });

const cachedBinary = <E, R>(
  cacheDir: string,
  out: string,
  name: string,
  patterns: ReadonlyArray<string>,
  make: (target: string) => Effect.Effect<number, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const key = yield* hashInputs(patterns);
    const cached = path.join(cacheDir, `${name}-${key}`);
    const dest = path.join(out, name);
    if (!(yield* fs.exists(cached))) {
      yield* fs.makeDirectory(cacheDir, { recursive: true });
      const staging = `${cached}.${process.pid}.tmp`;
      const code = yield* make(staging);
      if (code !== 0) {
        yield* fs.remove(staging).pipe(Effect.ignore);
        return code;
      }
      yield* fs
        .rename(staging, cached)
        .pipe(Effect.catch(() => fs.remove(staging).pipe(Effect.ignore)));
    }
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.remove(dest).pipe(Effect.ignore);
    yield* fs.symlink(cached, dest).pipe(Effect.catch(() => fs.copyFile(cached, dest)));
    return 0;
  });

const build = Effect.fn("Test.build")(function* (out: string) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cacheDir = path.resolve(".scratch/test-bin-cache");
  const release = (target: string) =>
    spawner
      .spawn(
        ChildProcess.make(
          "bun",
          ["run", "tools/build.ts", `${process.platform}-${process.arch}`, target],
          { stdout: "ignore", stderr: "inherit" },
        ),
      )
      .pipe(
        Effect.flatMap((child) => child.exitCode),
        Effect.map(Number),
        Effect.scoped,
      );
  return yield* Effect.all(
    [
      cachedBinary(
        cacheDir,
        out,
        "collie",
        [
          "src/**/*.{ts,tsx}",
          "workflows/**/*",
          "personas/**/*",
          "prompts/**/*",
          "tools/build.ts",
          "tools/hc-release.ts",
          "tools/release-tree.ts",
          "hc-pin.json",
          "package.json",
          "bun.lock",
        ],
        release,
      ),
      cachedBinary(
        cacheDir,
        out,
        "fake-forward",
        ["test/support/forwarder.ts", "package.json", "bun.lock"],
        (target) => compile("test/support/forwarder.ts", target),
      ),
      cachedBinary(
        cacheDir,
        out,
        "fake-ssh",
        ["test/support/fake-ssh*.ts", "package.json", "bun.lock"],
        (target) => compile("test/support/fake-ssh-main.ts", target),
      ),
      cachedBinary(
        cacheDir,
        out,
        "codex-server",
        ["test/support/codex-server.ts", "package.json", "bun.lock"],
        (target) => compile("test/support/codex-server.ts", target),
      ),
    ],
    { concurrency: "unbounded" },
  );
});

// WARNING: a cold cache sends a test's install to the registry, and a stalled fetch there outlasts the test's timeout.
const warmPackages = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "collie-test-packages-" });
  yield* fs.writeFileString(`${dir}/package.json`, testInstalls);
  yield* fs.writeFileString(`${dir}/.bunfig.toml`, testBunfig);
  const install = spawner
    .spawn(
      ChildProcess.make(process.execPath, ["install"], {
        cwd: dir,
        env: { HOME: dir, XDG_CONFIG_HOME: dir, BUN_INSTALL_CACHE_DIR: testPackages },
        extendEnv: true,
        stdout: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.flatMap((child) => child.exitCode),
      Effect.scoped,
      Effect.timeout("1 minute"),
      Effect.filterOrFail((code) => Number(code) === 0),
    );
  yield* install.pipe(
    Effect.retry({ times: 2 }),
    Effect.catch(() =>
      say("test: could not fill the package cache; a test that installs will reach the registry"),
    ),
  );
}).pipe(Effect.scoped);

const timings = ".scratch/test-timings.json";
const TimingsJson = Schema.fromJsonString(
  Schema.Struct({
    files: Schema.Record(Schema.String, Schema.Finite),
  }),
);

const runSuite = (targeted: boolean, kind: Kind, since: bigint, budget: Budget, seed: string) => {
  const request = requestOf(args, budget, targeted, kind);
  return turnFor(
    request,
    store,
    budget,
    lock,
    (hold) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const queued = (yield* Clock.monotonicTimeNanos) - since;
        const admittedAt = yield* pressureAt();
        yield* Console.error(`test: ${hold.workers} workers of a budget of ${budget.total}`);
        if (hold.fewer !== null) {
          yield* Console.error(`test: ${hold.fewer}`);
        }
        const out = yield* binDirectory(targeted);
        const flags = yield* timingFlags(targeted, timings, seed);
        const starts = `${out}/starts`;
        sweepEveryBase();
        const building = yield* Clock.monotonicTimeNanos;
        const [built] = yield* Effect.all([build(out), warmPackages], {
          concurrency: "unbounded",
        });
        if (Arr.some(built, (code) => code !== 0)) {
          yield* Console.error("test: could not build the executables the suite runs");
          return 1;
        }
        // WARNING: these are durations, never results; Bun still discovers every test and replaces the estimates.
        yield* prepareTimings(targeted, timings, seed);
        yield* fs.writeFileString(starts, "");
        const running = yield* Clock.monotonicTimeNanos;
        const child = yield* startOnHold(
          store,
          hold.id,
          ["bun", "test", `--parallel=${hold.workers}`, ...flags, ...request.args],
          {
            kind,
            env: {
              ...suiteEnv(),
              COLLIE_TEST_BINARY: `${out}/collie`,
              COLLIE_TEST_FAKE_FORGE: `${out}/fake-forward`,
              COLLIE_TEST_FAKE_SSH: `${out}/fake-ssh`,
              COLLIE_TEST_CODEX_SERVER: `${out}/codex-server`,
              COLLIE_TEST_STARTS: starts,
            },
            inherit: true,
          },
        );
        const exit = yield* Effect.promise(() => child.exited);
        const ended = yield* Clock.monotonicTimeNanos;
        const files = targeted
          ? null
          : yield* fs.readFileString(timings).pipe(
              Effect.flatMap(Schema.decodeEffect(TimingsJson)),
              Effect.map((recorded) => recorded.files),
              Effect.orElseSucceed(() => null),
            );
        const lines = report({
          queued: Number(queued) / 1_000_000_000,
          built: Number(running - building) / 1_000_000_000,
          ran: Number(ended - running) / 1_000_000_000,
          workers: hold.workers,
          budget,
          timings: files,
          starts: yield* fs.readFileString(starts).pipe(Effect.orElseSucceed(() => "")),
          admitted: admittedAt,
          ended: yield* pressureAt(),
        });
        yield* Effect.forEach(lines, (line) => Console.error(line), { discard: true });
        return exit;
      }).pipe(Effect.scoped),
    say,
  );
};

const lock = `${tmpdir()}/collie-test-suite-${process.getuid?.() ?? "user"}.lock`;

BunRuntime.runMain(
  Effect.gen(function* () {
    const since = yield* Clock.monotonicTimeNanos;
    const configured = yield* Config.String("COLLIE_TEST_BUDGET").pipe(Config.withDefault(""));
    const budget = budgetOf(availableParallelism(), configured);
    const path = yield* Path.Path;
    const seed = path.resolve(import.meta.dir, "test-timings.json");
    const [targeted, kind] = yield* Effect.all([isTargeted(args), kindOf(args, budget)]);
    return yield* runSuite(targeted, kind, since, budget, seed);
  }).pipe(
    Effect.tapCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Console.error(Cause.pretty(cause)),
    ),
    Effect.provide(BunServices.layer),
  ),
  {
    disableErrorReporting: true,
    teardown: (exit, onExit) =>
      Exit.isSuccess(exit) ? onExit(Number(exit.value)) : Runtime.defaultTeardown(exit, onExit),
  },
);
